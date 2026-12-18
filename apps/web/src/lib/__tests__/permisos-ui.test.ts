import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	esRolValido,
	normalizarRol,
	PERMISOS,
	puede,
	ROLES_VALIDOS,
} from "@finopenpos/api/permissions";

const src = (rel: string) =>
	readFileSync(join(import.meta.dir, "../../", rel), "utf8");

describe("puede(): la regla que usa la UI", () => {
	const casos: [string | null | undefined, boolean[]][] = [
		// guardarCompras, cedis, compraProveedor, registrarCanal, calibrarRendimiento, hojasDespiece, leerOperativo
		// 7 columnas del PR #42; vacío/null/undefined en false (fail-closed del PR #43), según CCB.
		["admin", [true, true, true, true, true, true, true]],
		["almacen", [true, true, true, true, false, false, true]],
		["cajero", [true, true, true, false, false, false, true]],
		["user", [false, false, false, false, false, false, false]],
		["", [false, false, false, false, false, false, false]],
		[null, [false, false, false, false, false, false, false]],
		[undefined, [false, false, false, false, false, false, false]],
	];
	const orden = [
		"guardarCompras",
		"cedis",
		"compraProveedor",
		"registrarCanal",
		"calibrarRendimiento",
		"hojasDespiece",
		"leerOperativo",
	] as const;

	test("cubre todos los permisos definidos", () => {
		expect([...orden].sort() as string[]).toEqual(Object.keys(PERMISOS).sort());
	});

	for (const [rol, esperado] of casos) {
		test(`rol ${JSON.stringify(rol)}`, () => {
			expect(orden.map((p) => puede(rol, p))).toEqual(esperado);
		});
	}

	test("normalizarRol: rol ausente o no válido es null (fail-closed)", () => {
		expect(normalizarRol(null)).toBeNull();
		expect(normalizarRol(undefined)).toBeNull();
		expect(normalizarRol("")).toBeNull();
		expect(normalizarRol("user")).toBeNull();
		expect(normalizarRol("Admin")).toBeNull();
		expect(normalizarRol(" admin")).toBeNull();
		expect(normalizarRol("almacen")).toBe("almacen");
	});

	test("esRolValido: solo admin, almacen y cajero", () => {
		expect([...ROLES_VALIDOS].sort()).toEqual(["admin", "almacen", "cajero"]);
		for (const r of ["admin", "almacen", "cajero"]) {
			expect(esRolValido(r)).toBe(true);
		}
		for (const r of [null, undefined, "", "user", "invitado", "Admin", 1]) {
			expect(esRolValido(r)).toBe(false);
		}
	});
});

describe("UI: lo que el rol no puede usar no se ofrece (sin FORBIDDEN)", () => {
	test("el layout de admin da el rol a las pantallas", () => {
		const layout = src("app/admin/layout.tsx");
		expect(layout).toContain("<RolProvider rol={user.role}>");
		expect(layout).toContain("if (!esRolValido(user.role))");
		expect(layout).toContain("Acceso denegado");
	});

	test("los routers usan la misma fuente de permisos que la UI", () => {
		const init = src("lib/trpc/init.ts");
		expect(init).toContain('from "@finopenpos/api/permissions"');
		const yields = src("lib/trpc/routers/yields.ts");
		for (const [proc, nombre] of [
			["savePurchases", "comprasProcedure"],
			["saveCedis", "cedisProcedure"],
			["addCedisSupplier", "cedisProcedure"],
			["recordSupplierPurchase", "compraProveedorProcedure"],
			["calibrateFromDay", "calibrarProcedure"],
			["create", "hojasProcedure"],
			["update", "hojasProcedure"],
			["delete", "hojasProcedure"],
		]) {
			expect(yields).toContain(`${proc}: ${nombre}`);
		}
	});

	test("products.registerChannelPurchase usa la fuente única y /admin/disassembly deshabilita el botón", () => {
		const products = src("lib/trpc/routers/products.ts");
		expect(products).toContain(
			"registerChannelPurchase: registrarCanalProcedure",
		);
		const init = src("lib/trpc/init.ts");
		expect(init).toContain('rolesCon("registrarCanal")');
		const page = src("app/admin/disassembly/page.tsx");
		expect(page).toContain('usePuede("registrarCanal")');
		expect(page).toContain("if (!puedeRegistrarCanal) return;");
		expect(page).toContain(
			"purchaseMutation.isPending ||\n\t\t\t\t\t\t\t\t\t\t!puedeRegistrarCanal",
		);
		expect(page).toContain("{!puedeRegistrarCanal && (");
	});

	test("/admin/purchase deshabilita Guardar sin permiso", () => {
		const page = src("app/admin/purchase/page.tsx");
		expect(page).toContain('usePuede("guardarCompras")');
		// PR #42 (CCB I-1): además del permiso, Guardar se deshabilita si hay
		// conflicto de versión o el día aún no cargó.
		expect(page).toMatch(
			/disabled=\{\s*saveMutation\.isPending\s*\|\|\s*!puedeGuardar\b/,
		);
		expect(page).toContain("if (!puedeGuardar) return;");
		expect(page).toContain("{!puedeGuardar && (");
	});

	test("/admin/cedis deshabilita guardar y agregar proveedor sin permiso", () => {
		const page = src("app/admin/cedis/page.tsx");
		expect(page).toContain('usePuede("cedis")');
		expect(page).toContain("!sups.length || !puedeCedis");
		expect(page).toContain("addSupplierMut.isPending || !puedeCedis");
		expect(page).toContain("{!puedeCedis && (");
	});

	test("/admin/yield oculta Guardar hoja y Calibrar sin permiso", () => {
		const page = src("app/admin/yield/page.tsx");
		expect(page).toContain('usePuede("hojasDespiece")');
		expect(page).toContain('usePuede("calibrarRendimiento")');
		expect(page).toContain("{puedeHojas && (");
		expect(page).toContain("{puedeCalibrar && (");
		expect(page).toContain("if (!puedeHojas) return;");
		expect(page).toContain("if (!puedeCalibrar) return;");
	});
});
