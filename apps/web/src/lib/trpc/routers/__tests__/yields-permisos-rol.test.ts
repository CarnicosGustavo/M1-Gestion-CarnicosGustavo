import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { createTestDb, makeUser, SCHEMA_DDL } from "./helpers";

const { pg, db } = createTestDb();
// Igual que en recetas-permisos-import.test.ts: en producción db.execute
// devuelve el arreglo de filas; PGlite devuelve { rows }.
const appDb = Object.create(db);
appDb.execute = async (q: any) => (await db.execute(q)).rows;
mock.module("@/lib/db", () => ({ db: appDb, pglite: pg }));

const { yieldsRouter } = await import("../yields");
const { createCallerFactory } = await import("../../init");
const { PERMISOS, puede } = await import("@finopenpos/api/permissions");

type Rol = "admin" | "almacen" | "cajero";
const asRole = (role: string | null | undefined) =>
	createCallerFactory(yieldsRouter)({
		user: makeUser(`u-${role ?? "sin-rol"}`, role as Rol),
	});

const sheet = {
	numCanales: 1,
	kgComprado: 10,
	items: [{ productName: "X", pieces: 1, kgTotal: 1 }],
};

/**
 * Cada acción con la llamada que la ejercita y el permiso que la gobierna. Los
 * datos son mínimos: solo importa si el guard de rol deja pasar (cualquier
 * resultado u otro error distinto de FORBIDDEN cuenta como "pasó el guard").
 */
const ACCIONES: {
	nombre: string;
	permiso: keyof typeof PERMISOS;
	llamar: (c: ReturnType<typeof asRole>) => Promise<unknown>;
}[] = [
	{
		nombre: "savePurchases",
		permiso: "guardarCompras",
		llamar: (c) => c.savePurchases({ date: "2026-10-01", rows: [] }),
	},
	{
		nombre: "saveCedis",
		permiso: "cedis",
		llamar: (c) => c.saveCedis({ rows: [] }),
	},
	{
		nombre: "addCedisSupplier",
		permiso: "cedis",
		llamar: (c) => c.addCedisSupplier({ date: "2026-10-01", supplier: "P" }),
	},
	{
		nombre: "recordSupplierPurchase",
		permiso: "compraProveedor",
		llamar: (c) =>
			c.recordSupplierPurchase({ date: "2026-10-01", supplier: "P" } as any),
	},
	{
		nombre: "calibrateFromDay",
		permiso: "calibrarRendimiento",
		llamar: (c) => c.calibrateFromDay({ date: "2026-10-01" }),
	},
	{
		nombre: "create (hoja)",
		permiso: "hojasDespiece",
		llamar: (c) => c.create(sheet),
	},
	{
		nombre: "update (hoja)",
		permiso: "hojasDespiece",
		llamar: (c) => c.update({ ...sheet, id: 1 }),
	},
	{
		nombre: "delete (hoja)",
		permiso: "hojasDespiece",
		llamar: (c) => c.delete({ id: 1 }),
	},
];

// Tabla esperada, escrita a mano (no derivada de PERMISOS) para que un cambio
// accidental en permissions.ts rompa la prueba.
const ESPERADO: Record<keyof typeof PERMISOS, Rol[]> = {
	guardarCompras: ["admin", "almacen", "cajero"],
	cedis: ["admin", "almacen", "cajero"],
	compraProveedor: ["admin", "almacen", "cajero"],
	calibrarRendimiento: ["admin"],
	hojasDespiece: ["admin"],
};

const ROLES_CONOCIDOS: Rol[] = ["admin", "almacen", "cajero"];
// "user" es el valor por defecto de la columna role en la BD; vacío/ausente el
// servidor lo trata como cajero.
const ROLES_AJENOS = ["user", "invitado"];

async function codigo(fn: () => Promise<unknown>): Promise<string | null> {
	try {
		await fn();
		return null;
	} catch (e) {
		return (e as any)?.code ?? "ERROR";
	}
}

beforeAll(async () => {
	await pg.exec(SCHEMA_DDL);
});
afterAll(async () => {
	await pg.close();
});

describe("permisos por rol (P30-4 relajado)", () => {
	it("la tabla de PERMISOS es la acordada", () => {
		for (const [permiso, roles] of Object.entries(ESPERADO)) {
			expect([...PERMISOS[permiso as keyof typeof PERMISOS]]).toEqual(roles);
		}
	});

	for (const accion of ACCIONES) {
		describe(accion.nombre, () => {
			for (const rol of ROLES_CONOCIDOS) {
				const debePasar = ESPERADO[accion.permiso].includes(rol);
				it(`${rol}: ${debePasar ? "pasa el guard" : "FORBIDDEN"}`, async () => {
					const c = await codigo(() => accion.llamar(asRole(rol)));
					if (debePasar) expect(c).not.toBe("FORBIDDEN");
					else expect(c).toBe("FORBIDDEN");
				});
			}
			for (const rol of ROLES_AJENOS) {
				it(`rol desconocido "${rol}": FORBIDDEN`, async () => {
					expect(await codigo(() => accion.llamar(asRole(rol)))).toBe(
						"FORBIDDEN",
					);
				});
			}
			it("sin rol (vacío) se trata como cajero, igual que en la UI", async () => {
				const c = await codigo(() => accion.llamar(asRole("")));
				const comoCajero = ESPERADO[accion.permiso].includes("cajero");
				if (comoCajero) expect(c).not.toBe("FORBIDDEN");
				else expect(c).toBe("FORBIDDEN");
			});
			it("sin sesión: UNAUTHORIZED", async () => {
				const anon = createCallerFactory(yieldsRouter)({ user: null });
				expect(await codigo(() => accion.llamar(anon as any))).toBe(
					"UNAUTHORIZED",
				);
			});
		});
	}

	it("servidor y UI coinciden: puede() == guard de cada acción, para todos los roles", async () => {
		for (const accion of ACCIONES) {
			for (const rol of [...ROLES_CONOCIDOS, ...ROLES_AJENOS, "", null]) {
				const c = await codigo(() => accion.llamar(asRole(rol)));
				expect(c === "FORBIDDEN").toBe(!puede(rol, accion.permiso));
			}
		}
	});
});
