-- 0006: roles estrictos (I-1). Decisión de Beto: no existe el «usuario sin rol».
--
-- Todo usuario debe tener exactamente uno de: admin, almacen, cajero.
--   1. Promueve a 'admin' las cuentas con rol 'user', NULL o vacío.
--   2. Verifica que no quede ningún otro valor fuera de admin/cajero/almacen.
--   3. Quita el DEFAULT 'user', pone NOT NULL y agrega el CHECK.
--
-- PRODUCCIÓN (dato de solo lectura confirmado por Infra): public."user" tiene
-- 3 usuarios (2 admin, 1 user, 0 NULL, 0 ''). Beto decidió que las tres cuentas
-- existentes (cgustavoarnulfo@gmail.com, test@carnicosgustavo.com y
-- abalderas.dev@gmail.com) queden con rol admin por ahora, así que el paso 1
-- promueve a cgustavoarnulfo@gmail.com de 'user' a 'admin'.
--
-- NO APLICAR EN PRODUCCIÓN sin respaldo previo y sin el OK explícito de Beto.
-- Antes de aplicarla, conviene desplegar el código de este PR solo después de
-- la migración o junto con ella: con el código nuevo, una cuenta con rol
-- 'user' queda sin acceso (fail-closed).

-- 1. Cuentas sin rol válido conocido ('user', NULL o vacío) pasan a admin.
UPDATE "user" SET role = 'admin' WHERE role IS NULL OR btrim(role) = '' OR role = 'user';--> statement-breakpoint

-- 2. Verificación: si queda cualquier otro valor, abortar con mensaje claro.
DO $$
DECLARE
	invalidos integer;
	valores text;
BEGIN
	SELECT count(*), string_agg(DISTINCT quote_literal(coalesce(role, 'NULL')), ', ')
	INTO invalidos, valores
	FROM "user"
	WHERE role IS NULL OR role NOT IN ('admin', 'cajero', 'almacen');

	IF invalidos > 0 THEN
		RAISE EXCEPTION 'Migración 0006 detenida: % usuario(s) con rol fuera de admin, cajero, almacen (valores: %). Corrige su rol antes de volver a correrla. No se modificó la estructura.', invalidos, valores;
	END IF;
END $$;--> statement-breakpoint

-- 3. Estructura.
ALTER TABLE "user" ALTER COLUMN "role" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET NOT NULL;--> statement-breakpoint
-- Idempotente (I-1): solo agrega el CHECK si no existe ya en "user"
-- (segunda ejecución, o base creada con supabase/schema/app_tables.sql).
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conname = 'user_role_valido' AND conrelid = '"user"'::regclass
	) THEN
		ALTER TABLE "user" ADD CONSTRAINT "user_role_valido" CHECK ("user"."role" IN ('admin', 'cajero', 'almacen'));
	END IF;
END $$;
