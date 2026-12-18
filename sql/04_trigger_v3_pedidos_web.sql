-- Copia legible del trigger v3. La fuente canonica es:
--   supabase/migrations/20261218153000_sync_web_orders_trigger_v3.sql
-- No editar aqui: editar la migracion y volver a copiar.

-- ============================================================================
-- 20261218153000_sync_web_orders_trigger_v3.sql
-- Trigger v3: web_orders → orders con el vocabulario de estados de M1 y el
-- precio correcto, para que el flujo pedido → báscula → cobro → ticket
-- funcione de punta a punta sin teclear precios a mano.
--
-- Qué cambia (v2 → v3), con lo observado en producción el 18 dic 2026:
--
--  1. ESTADO DEL PEDIDO. La v2 dejaba la orden en 'pending' (minúscula), un
--     estado que M1 no conoce. La Cola de Cobro (orders.getReadyToCharge)
--     solo acepta 'LISTA_PARA_COBRO' y 'PARCIAL_DISPONIBLE', así que un pedido
--     web que no requería pesaje NUNCA llegaba al cobro ni generaba ticket.
--     La v3 deja la orden en 'PENDIENTE_PESAJE' o 'LISTA_PARA_COBRO'.
--
--  2. PRECIO DEL RENGLÓN. La v2 copiaba products.price_per_piece, que es
--     0.00 en 86 de los 87 productos por peso (el precio vive en
--     customer_prices). El renglón llegaba sin precio y su subtotal era 0.
--     La v3 resuelve el precio como lo hace la app (weighing-station-v2/
--     pricing.ts): por peso, customer_prices (último precio del cliente) y
--     luego products.price_per_kg; por pieza, products.price_per_piece.
--     Se guarda en CENTAVOS, igual que el resto de M1.
--
--  3. TOTAL DE LA ORDEN. La v2 la dejaba en 0.00; ahora es la suma de los
--     subtotales.
--
--  4. quantity_pieces de un renglón por peso: la v2 ponía la cantidad pedida;
--     M1 usa NULL en renglones por peso (regla R2-5).
--
--  5. Renglón por kilo sin producto en el catálogo: si el renglón llega con
--     unit='kg' y no se encuentra el producto, queda PENDIENTE_PESAJE para que
--     se pese de todos modos.
--
-- No destructivo: solo CREATE OR REPLACE de la función del trigger. No toca
-- pedidos existentes (la reparación de los atascados va en el script aparte,
-- sql/05_reparar_pedidos_web_pendientes.sql).
-- ============================================================================

DROP TRIGGER IF EXISTS sync_web_orders_trigger ON web_orders;
DROP FUNCTION IF EXISTS sync_web_order_to_dashboard();

CREATE OR REPLACE FUNCTION sync_web_order_to_dashboard()
RETURNS TRIGGER AS $$
DECLARE
  v_customer_id  INTEGER;
  v_order_id     INTEGER;
  v_item         JSONB;
  v_product_id   INTEGER;
  v_piece_price  NUMERIC(10,2);
  v_kg_price     NUMERIC(10,2);
  v_price_pesos  NUMERIC(10,2);
  v_unit_price   NUMERIC(10,2);   -- siempre en CENTAVOS
  v_needs_weigh  BOOLEAN;
  v_any_weighing BOOLEAN := false;
  v_total        NUMERIC(10,2) := 0;
  v_subtotal     NUMERIC(10,2);
  v_qty          INTEGER;
BEGIN
  -- Solo los canales web: sitio y app de pedidos.
  IF NEW.source NOT IN ('website', 'pedidos-app') THEN
    RETURN NEW;
  END IF;

  -- ------------------------------------------------------------------
  -- 1. Cliente por teléfono (se crea o se actualiza con los datos nuevos)
  -- ------------------------------------------------------------------
  INSERT INTO customers (
    whatsapp_phone, name, phone, address, notes,
    status, user_uid, email, created_at
  ) VALUES (
    NEW.phone,
    NEW.business_name,
    NEW.phone,
    NEW.delivery_address,
    NEW.notes,
    'active',
    'system',
    NEW.phone || '@web.carnicosgustavo.com',
    NOW()
  )
  ON CONFLICT (whatsapp_phone) DO UPDATE SET
    name    = EXCLUDED.name,
    phone   = EXCLUDED.phone,
    address = EXCLUDED.address,
    notes   = EXCLUDED.notes
  RETURNING id INTO v_customer_id;

  IF v_customer_id IS NULL THEN
    SELECT id INTO v_customer_id
    FROM customers WHERE whatsapp_phone = NEW.phone LIMIT 1;
  END IF;

  IF v_customer_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- ------------------------------------------------------------------
  -- 2. Encabezado del pedido. El estado se corrige al final, cuando ya
  --    se sabe qué renglones hay (ver paso 4).
  -- ------------------------------------------------------------------
  INSERT INTO orders (
    customer_id, status, total_amount, user_uid,
    notes, delivery_address, requires_weighing,
    web_order_id, created_at, updated_at
  ) VALUES (
    v_customer_id, 'PENDIENTE_PESAJE', '0.00', 'system',
    NEW.notes, NEW.delivery_address, false,
    NEW.id, NOW(), NOW()
  )
  RETURNING id INTO v_order_id;

  IF v_order_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- ------------------------------------------------------------------
  -- 3. Renglones
  -- ------------------------------------------------------------------
  FOR v_item IN SELECT jsonb_array_elements(NEW.items)
  LOOP
    v_product_id  := NULL;
    v_piece_price := NULL;
    v_kg_price    := NULL;
    v_needs_weigh := false;

    -- Producto por nombre (la app y el sitio mandan el nombre del catálogo).
    SELECT id, price_per_piece, price_per_kg, is_sellable_by_weight
      INTO v_product_id, v_piece_price, v_kg_price, v_needs_weigh
      FROM products
      WHERE LOWER(TRIM(name)) = LOWER(TRIM(v_item->>'name'))
        AND active = true
      LIMIT 1;

    -- Si no se encontró por nombre, probar con el id numérico.
    IF v_product_id IS NULL AND (v_item->>'productId') ~ '^\d+$' THEN
      SELECT id, price_per_piece, price_per_kg, is_sellable_by_weight
        INTO v_product_id, v_piece_price, v_kg_price, v_needs_weigh
        FROM products
        WHERE id = (v_item->>'productId')::INTEGER
        LIMIT 1;
    END IF;

    v_qty := COALESCE((v_item->>'quantity')::INTEGER, 0);

    -- Si el renglón llega por kilo pero el producto no está en el catálogo,
    -- se pesa igual (la báscula y el precio los pone la operadora).
    IF COALESCE(v_needs_weigh, false) = false
       AND LOWER(COALESCE(v_item->>'unit', '')) = 'kg' THEN
      v_needs_weigh := true;
    END IF;

    -- Precio en pesos y luego en centavos (M1 guarda unit_price en centavos).
    v_price_pesos := NULL;
    IF v_needs_weigh THEN
      -- Último precio cobrado a este cliente por este producto.
      SELECT cp.price_per_kg INTO v_price_pesos
        FROM customer_prices cp
        WHERE cp.customer_id = v_customer_id
          AND cp.product_id = v_product_id
        LIMIT 1;
      -- Precio base del catálogo.
      IF v_price_pesos IS NULL OR v_price_pesos <= 0 THEN
        v_price_pesos := v_kg_price;
      END IF;
    ELSE
      v_price_pesos := v_piece_price;
    END IF;

    v_unit_price := ROUND(COALESCE(v_price_pesos, 0) * 100, 2);

    -- El subtotal de un renglón por kilo se calcula al pesarlo; por pieza,
    -- con la cantidad pedida.
    IF v_needs_weigh THEN
      v_subtotal := 0.00;
    ELSE
      v_subtotal := ROUND(v_qty * v_unit_price, 2);
    END IF;
    v_total := v_total + v_subtotal;

    INSERT INTO order_items (
      order_id,
      product_id,
      product_name,
      quantity,
      quantity_pieces,
      quantity_kg,
      unit_price,
      subtotal,
      status,
      created_at
    ) VALUES (
      v_order_id,
      v_product_id,
      v_item->>'name',
      v_qty,
      -- R2-5: los renglones por peso no guardan piezas.
      CASE WHEN v_needs_weigh THEN NULL ELSE v_qty END,
      NULL,
      v_unit_price,
      v_subtotal,
      CASE WHEN v_needs_weigh THEN 'PENDIENTE_PESAJE' ELSE 'COMPLETADO' END,
      NOW()
    );

    IF v_needs_weigh THEN
      v_any_weighing := true;
    END IF;

    v_product_id := NULL;
    v_piece_price := NULL;
    v_kg_price := NULL;
    v_needs_weigh := NULL;
  END LOOP;

  -- ------------------------------------------------------------------
  -- 4. Cierre de la orden con el estado que M1 entiende
  -- ------------------------------------------------------------------
  UPDATE orders
     SET requires_weighing = v_any_weighing,
         total_amount      = v_total,
         -- orders.status es de tipo ENUM (order_status): el CASE se castea.
         status            = (CASE
                               WHEN v_any_weighing THEN 'PENDIENTE_PESAJE'
                               ELSE 'LISTA_PARA_COBRO'
                             END)::order_status,
         updated_at        = NOW()
   WHERE id = v_order_id;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE TRIGGER sync_web_orders_trigger
AFTER INSERT ON web_orders
FOR EACH ROW
EXECUTE FUNCTION sync_web_order_to_dashboard();

-- ---------------------------------------------------------------------------
-- ACL: la función sigue siendo SECURITY DEFINER y NO se expone a anon ni a
-- authenticated (mismo criterio que sql/03_security_hardening.sql).
-- El trigger no necesita EXECUTE del rol que inserta.
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.sync_web_order_to_dashboard() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.sync_web_order_to_dashboard() TO service_role;

-- Verificación
SELECT 'Trigger instalado:' AS info, trigger_name, event_object_table
  FROM information_schema.triggers
 WHERE trigger_name = 'sync_web_orders_trigger';
