-- ============================================================================
-- 05_reparar_pedidos_web_pendientes.sql
-- Reparación de los pedidos que dejó el trigger v2 en estado 'pending' y de los
-- renglones por peso que entraron sin precio (unit_price = 0).
--
-- Contexto (producción, 18 dic 2026):
--   * El trigger v2 creaba la orden con status 'pending' (minúscula). M1 solo
--     entiende PENDIENTE_PESAJE / LISTA_PARA_COBRO / PARCIAL_DISPONIBLE /
--     COMPLETADA. La Cola de Cobro (getReadyToCharge) exige LISTA_PARA_COBRO o
--     PARCIAL_DISPONIBLE: un pedido 'pending' no se cobra y no hay ticket.
--   * El trigger v2 copiaba products.price_per_piece, que es 0.00 en 86 de los
--     87 productos por peso. Esos renglones llegaron sin precio y con subtotal
--     0.
--
-- Solo toca pedidos NO cobrados. Es idempotente: se puede correr más de una
-- vez. Antes de correrlo, haz un respaldo de las tablas orders y order_items.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0) Vista previa: qué se va a tocar (descomenta para revisar antes)
-- ---------------------------------------------------------------------------
-- SELECT o.id, o.status, o.requires_weighing, o.web_order_id, o.total_amount,
--        count(i.id) AS renglones,
--        count(i.id) FILTER (WHERE i.unit_price = 0) AS sin_precio
--   FROM orders o
--   LEFT JOIN order_items i ON i.order_id = o.id
--  WHERE o.status = 'pending'
--     OR (o.status IN ('PENDIENTE_PESAJE','LISTA_PARA_COBRO','PARCIAL_DISPONIBLE')
--         AND EXISTS (SELECT 1 FROM order_items x
--                      WHERE x.order_id = o.id AND x.unit_price = 0))
--  GROUP BY o.id, o.status, o.requires_weighing, o.web_order_id, o.total_amount
--  ORDER BY o.id;

-- ---------------------------------------------------------------------------
-- 1) Precio de los renglones sin precio (unit_price = 0) en pedidos sin cobrar.
--    Por peso: último precio del cliente (customer_prices) y luego el precio
--    base del catálogo (price_per_kg). Por pieza: price_per_piece.
--    El resultado se guarda en CENTAVOS, como el resto de M1.
-- ---------------------------------------------------------------------------
-- En un UPDATE ... FROM la tabla destino no se puede referenciar en el
-- FROM, así que el precio se resuelve con subconsultas correlacionadas.
UPDATE order_items i
   SET unit_price = ROUND(COALESCE(
         (SELECT cp.price_per_kg
            FROM customer_prices cp
           WHERE cp.customer_id = (SELECT o2.customer_id FROM orders o2 WHERE o2.id = i.order_id)
             AND cp.product_id = i.product_id
           LIMIT 1),
         (SELECT CASE WHEN COALESCE(p.is_sellable_by_weight, false)
                      THEN p.price_per_kg ELSE p.price_per_piece END
            FROM products p
           WHERE p.id = i.product_id),
         0) * 100, 2)
 WHERE i.unit_price = 0
   AND EXISTS (
     SELECT 1 FROM orders o
      WHERE o.id = i.order_id
        AND o.status IN ('pending','PENDIENTE_PESAJE','LISTA_PARA_COBRO','PARCIAL_DISPONIBLE')
        AND NOT EXISTS (
          SELECT 1 FROM order_items c
           WHERE c.order_id = o.id AND c.status = 'COBRADO'));

-- ---------------------------------------------------------------------------
-- 2) Subtotal de los renglones ya pesados: kg × precio, o piezas × precio.
-- ---------------------------------------------------------------------------
UPDATE order_items i
   SET subtotal = ROUND(
         CASE
           WHEN COALESCE(i.quantity_kg, 0) > 0 THEN COALESCE(i.quantity_kg, 0) * i.unit_price
           WHEN COALESCE(i.quantity_pieces, 0) > 0 THEN COALESCE(i.quantity_pieces, 0) * i.unit_price
           ELSE 0
         END, 2)
 WHERE i.status = 'PESADO'
   AND i.unit_price > 0
   AND EXISTS (
     SELECT 1 FROM orders o
      WHERE o.id = i.order_id
        AND o.status IN ('pending','PENDIENTE_PESAJE','LISTA_PARA_COBRO','PARCIAL_DISPONIBLE'));

-- ---------------------------------------------------------------------------
-- 3) Total de la orden = suma de sus renglones.
-- ---------------------------------------------------------------------------
UPDATE orders o
   SET total_amount = (
         SELECT COALESCE(SUM(i.subtotal), 0)
           FROM order_items i
          WHERE i.order_id = o.id),
       updated_at = NOW()
 WHERE o.status IN ('pending','PENDIENTE_PESAJE','LISTA_PARA_COBRO','PARCIAL_DISPONIBLE')
   AND NOT EXISTS (
     SELECT 1 FROM order_items c
      WHERE c.order_id = o.id AND c.status = 'COBRADO');

-- ---------------------------------------------------------------------------
-- 4) Estado de las órdenes 'pending' → estados que M1 entiende.
--    PENDIENTE_PESAJE si queda algo por pesar; si no, LISTA_PARA_COBRO (entra
--    a la Cola de Cobro y de ahí al ticket).
-- ---------------------------------------------------------------------------
-- orders.status es de tipo ENUM (order_status): el CASE se castea.
UPDATE orders o
   SET status = (CASE
                  WHEN EXISTS (SELECT 1 FROM order_items i
                                WHERE i.order_id = o.id AND i.status = 'PENDIENTE_PESAJE')
                  THEN 'PENDIENTE_PESAJE'
                  ELSE 'LISTA_PARA_COBRO'
                END)::order_status,
       requires_weighing = EXISTS (SELECT 1 FROM order_items i
                                     WHERE i.order_id = o.id AND i.status = 'PENDIENTE_PESAJE'),
       updated_at = NOW()
 WHERE o.status = 'pending';

-- ---------------------------------------------------------------------------
-- 5) Verificación
-- ---------------------------------------------------------------------------
SELECT 'Pedidos por estado' AS info, status, count(*)
  FROM orders GROUP BY status ORDER BY 2;

SELECT 'Pedidos atascados (pending)' AS info, count(*)
  FROM orders WHERE status = 'pending';

SELECT 'Renglones sin precio en pedidos sin cobrar' AS info, count(*)
  FROM order_items i
  JOIN orders o ON o.id = i.order_id
 WHERE i.unit_price = 0
   AND o.status IN ('PENDIENTE_PESAJE','LISTA_PARA_COBRO','PARCIAL_DISPONIBLE');

COMMIT;
