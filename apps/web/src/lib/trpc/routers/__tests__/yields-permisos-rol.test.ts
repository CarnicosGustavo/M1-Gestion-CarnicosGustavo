import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeUser, SCHEMA_DDL } from "./helpers";

const { pg, db } = createTestDb();
// Igual que en recetas-permisos-import.test.ts: en producción db.execute
// devuelve el arreglo de filas; PGlite devuelve { rows }.
const appDb = Object.create(db);
appDb.execute = async (q: any) => (await db.execute(q)).rows;
// syncCanalStock corre dentro de una transacción: allí también se adapta execute.
appDb.transaction = (fn: any, cfg?: any) =>
	db.transaction(async (tx: any) => {
		const t = Object.create(tx);
		t.execute = async (q: any) => (await tx.execute(q)).rows;
		return fn(t);
	}, cfg);
mock.module("@/lib/db", () => ({ db: appDb, pglite: pg }));

const { yieldsRouter } = await import("../yields");
const { productsRouter } = await import("../products");
const { createCallerFactory } = await import("../../init");
const { PERMISOS, puede } = await import("@finopenpos/api/permissions");
const { channelPurchases, productTransformations, products, yieldSheets } =
	await import("@/lib/db/schema");

type Rol = "admin" | "almacen" | "cajero";
type Permiso = keyof typeof PERMISOS;

/** Identidades a probar. `rol` undefined/null/"" = rol ausente (se deniega). */
const IDENTIDADES: { etiqueta: string; rol: string | null | undefined }[] = [
	{ etiqueta: "admin", rol: "admin" },
	{ etiqueta: "almacen", rol: "almacen" },
	{ etiqueta: "cajero", rol: "cajero" },
	{ etiqueta: "user", rol: "user" },
	{ etiqueta: "invitado", rol: "invitado" },
	{ etiqueta: "vacio", rol: "" },
	{ etiqueta: "undefined", rol: undefined },
	{ etiqueta: "null", rol: null },
];

const usuario = (i: { etiqueta: string; rol: string | null | undefined }) =>
	makeUser(`u-${i.etiqueta}`, i.rol as any);
const yieldsAs = (i: (typeof IDENTIDADES)[number]) =>
	createCallerFactory(yieldsRouter)({ user: usuario(i) });
const productsAs = (i: (typeof IDENTIDADES)[number]) =>
	createCallerFactory(productsRouter)({ user: usuario(i) });

// ── Datos de prueba por usuario ────────────────────────────────────────────
const DIA = "2026-10-01";
const DIA_CAL = "2026-10-02";
const DIA_CEDIS = "2026-10-03";
const compraId: Record<string, number> = {};
const piezaId: Record<string, number> = {};
let hojaId = 0;
let recetaCalId = 0;
let hojaBorradaId = 0;
const canalesAntes: Record<string, number> = {};
const stockCanalAntes: Record<string, number> = {};

async function codigo(fn: () => Promise<unknown>): Promise<string | null> {
	try {
		await fn();
		return null;
	} catch (e) {
		return (e as any)?.code ?? "ERROR";
	}
}

async function stockCanal() {
	const [c] = await db
		.select()
		.from(products)
		.where(eq(products.name, "Canal Americano"));
	return c?.stock_pieces ?? 0;
}

async function contarCompras(uid: string, proveedor: string) {
	const filas = await db
		.select({ id: channelPurchases.id })
		.from(channelPurchases)
		.where(
			and(
				eq(channelPurchases.user_uid, uid),
				eq(channelPurchases.supplier, proveedor),
			),
		);
	return filas.length;
}

beforeAll(async () => {
	await pg.exec(SCHEMA_DDL);
	for (const i of IDENTIDADES) {
		const uid = `u-${i.etiqueta}`;
		// compras sembradas: una para calibrar (DIA_CAL) y otra para CEDIS (DIA_CEDIS)
		if (i.etiqueta === "admin") {
			await db.insert(channelPurchases).values({
				supplier: "Prov",
				num_medias: 2,
				total_kg: "100.000",
				purchase_date: DIA_CAL,
				user_uid: uid,
			});
		}
		const [c] = await db
			.insert(channelPurchases)
			.values({
				supplier: "Prov",
				num_medias: 2,
				total_kg: "100.000",
				purchase_date: DIA_CEDIS,
				user_uid: uid,
			})
			.returning({ id: channelPurchases.id });
		compraId[i.etiqueta] = c.id;
		// producto para la compra a proveedor
		const [p] = await db
			.insert(products)
			.values({ name: `PIEZA ${i.etiqueta}`, user_uid: uid } as any)
			.returning({ id: products.id });
		piezaId[i.etiqueta] = p.id;
	}
	// Un solo canal padre en el catálogo compartido (antes había uno por
	// usuario, porque cada cuenta veía solo sus productos).
	await db.insert(products).values({
		name: "Canal Americano",
		is_parent_product: true,
		user_uid: "u-admin",
	} as any);
	const [h] = await db
		.insert(yieldSheets)
		.values({
			num_canales: 1,
			kg_comprado: "10.000",
			user_uid: "u-admin",
		} as any)
		.returning({ id: yieldSheets.id });
	hojaId = h.id;

	// Para calibrateFromDay: receta CALIB-CANAL → CALIB-LOMO con ratio 0.1 y 20 kg
	// pesados ese día contra 100 kg de canal (admin, DIA_CAL) → ratio nuevo 0.2.
	const [canal] = await db
		.insert(products)
		.values({ name: "CALIB-CANAL", user_uid: "u-admin" } as any)
		.returning({ id: products.id });
	const [lomo] = await db
		.insert(products)
		.values({ name: "CALIB-LOMO", user_uid: "u-admin" } as any)
		.returning({ id: products.id });
	const [receta] = await db
		.insert(productTransformations)
		.values({
			parent_product_id: canal.id,
			child_product_id: lomo.id,
			yield_quantity_pieces: "1",
			yield_weight_ratio: "0.1000",
			transformation_type: "BASE",
			is_variant: false,
			is_active: true,
		})
		.returning({ id: productTransformations.id });
	recetaCalId = receta.id;
	await pg.exec(`
		INSERT INTO customers (id, name, user_uid) VALUES (9101, 'C', 'u-admin');
		INSERT INTO orders (id, customer_id, user_uid, created_at)
			VALUES (9101, 9101, 'u-admin', '${DIA_CAL} 12:00:00+00');
		INSERT INTO order_items (order_id, product_id, quantity_kg, status)
			VALUES (9101, ${lomo.id}, 20, 'PESADO');
	`);
});
afterAll(async () => {
	await pg.close();
});

const sheet = {
	numCanales: 1,
	kgComprado: 10,
	items: [{ productName: "X", pieces: 1, kgTotal: 1 }],
};

/**
 * Cada acción: la llamada que la ejercita, el permiso que la gobierna y, para
 * los roles permitidos, la verificación de que de verdad se ejecutó (éxito y
 * efecto en la BD), no solo que el guard dejó pasar.
 */
interface Accion {
	nombre: string;
	ruta: "yields" | "products";
	procedimiento: string;
	permiso: Permiso;
	llamar: (i: (typeof IDENTIDADES)[number]) => Promise<any>;
	verificar: (res: any, i: (typeof IDENTIDADES)[number]) => Promise<void>;
}

const ACCIONES: Accion[] = [
	{
		// PR #42 (CCB I-3): lecturas compartidas solo para roles operativos.
		// La matriz completa de las 10 lecturas está en yields-multicuenta.test.ts.
		nombre: "purchasesByDate (lectura)",
		ruta: "yields",
		procedimiento: "purchasesByDate",
		permiso: "leerOperativo",
		llamar: (i) => yieldsAs(i).purchasesByDate({ date: DIA }),
		verificar: async (res) => {
			expect(Array.isArray(res)).toBe(true);
		},
	},
	{
		nombre: "savePurchases",
		ruta: "yields",
		procedimiento: "savePurchases",
		permiso: "guardarCompras",
		llamar: async (i) =>
			yieldsAs(i).savePurchases({
				// Versión actual del día (concurrencia optimista, PR #42 I-1).
				expectedVersion: (
					await yieldsAs(IDENTIDADES[0]).purchaseDay({ date: DIA })
				).version,
				date: DIA,
				rows: [{ supplier: "P", canales: 2, kg: 90 } as any],
			}),
		verificar: async (res, i) => {
			expect(res).toMatchObject({ success: true, count: 1 });
			const filas = await db
				.select()
				.from(channelPurchases)
				.where(
					and(
						eq(channelPurchases.user_uid, `u-${i.etiqueta}`),
						eq(channelPurchases.purchase_date, DIA),
					),
				);
			expect(filas.length).toBe(1);
			expect(Number(filas[0].total_kg)).toBe(90);
		},
	},
	{
		nombre: "saveCedis",
		ruta: "yields",
		procedimiento: "saveCedis",
		permiso: "cedis",
		llamar: (i) =>
			yieldsAs(i).saveCedis({
				rows: [
					{
						id: compraId[i.etiqueta] ?? 0,
						mode: "total",
						totalKg: 95,
						totalCanales: 2,
					},
				],
			}),
		verificar: async (res, i) => {
			expect(res).toMatchObject({ success: true, count: 1 });
			const [f] = await db
				.select()
				.from(channelPurchases)
				.where(eq(channelPurchases.id, compraId[i.etiqueta]));
			expect(Number(f.verified_kg)).toBe(95);
			expect(f.verified_canales).toBe(2);
		},
	},
	{
		nombre: "addCedisSupplier",
		ruta: "yields",
		procedimiento: "addCedisSupplier",
		permiso: "cedis",
		llamar: (i) =>
			yieldsAs(i).addCedisSupplier({
				date: DIA,
				supplier: `Nuevo ${i.etiqueta}`,
			}),
		verificar: async (res, i) => {
			expect(typeof res.id).toBe("number");
			const [f] = await db
				.select()
				.from(channelPurchases)
				.where(eq(channelPurchases.id, res.id));
			expect(f.supplier).toBe(`Nuevo ${i.etiqueta}`);
			expect(f.user_uid).toBe(`u-${i.etiqueta}`);
		},
	},
	{
		nombre: "recordSupplierPurchase",
		ruta: "yields",
		procedimiento: "recordSupplierPurchase",
		permiso: "compraProveedor",
		llamar: (i) =>
			yieldsAs(i).recordSupplierPurchase({
				date: DIA,
				supplier: "P",
				items: [{ productId: piezaId[i.etiqueta] ?? 0, pieces: 3, kg: 5 }],
			}),
		verificar: async (res, i) => {
			expect(res).toMatchObject({ success: true, count: 1 });
			// El conteo no basta: el inventario del propio usuario sí subió.
			const [p] = await db
				.select()
				.from(products)
				.where(eq(products.id, piezaId[i.etiqueta]));
			expect(p.stock_pieces).toBe(3);
			expect(Number(p.stock_kg)).toBe(5);
		},
	},
	{
		nombre: "registerChannelPurchase (products)",
		ruta: "products",
		procedimiento: "registerChannelPurchase",
		permiso: "registrarCanal",
		llamar: async (i) => {
			stockCanalAntes[i.etiqueta] = await stockCanal();
			canalesAntes[i.etiqueta] = await contarCompras(
				`u-${i.etiqueta}`,
				`Canal ${i.etiqueta}`,
			);
			return productsAs(i).registerChannelPurchase({
				purchaseMode: "CANAL_COMPLETO",
				qtyAmericano: 1,
				totalWeightKg: 50,
				supplier: `Canal ${i.etiqueta}`,
			});
		},
		verificar: async (res, i) => {
			expect(res.success).toBe(true);
			expect(res.totalPieces).toBe(2);
			expect(res.allocations.length).toBe(1);
			// Stock compartido: cada registro suma 2 medias al mismo canal.
			expect(res.allocations[0].newStock).toBe(stockCanalAntes[i.etiqueta] + 2);
			// Proveedor único por usuario: exactamente +1 renglón (si faltara el
			// insert, la cuenta no cambiaría) y con las medias registradas.
			const uid = `u-${i.etiqueta}`;
			const proveedor = `Canal ${i.etiqueta}`;
			expect(await contarCompras(uid, proveedor)).toBe(
				canalesAntes[i.etiqueta] + 1,
			);
			const [fila] = await db
				.select()
				.from(channelPurchases)
				.where(
					and(
						eq(channelPurchases.user_uid, uid),
						eq(channelPurchases.supplier, proveedor),
					),
				);
			expect(fila.num_medias).toBe(2);
			expect(Number(fila.total_kg)).toBe(50);
			// y el stock del canal en la BD subió a 2 medias
			const [canal] = await db
				.select()
				.from(products)
				.where(eq(products.name, "Canal Americano"));
			expect(canal.stock_pieces).toBe(stockCanalAntes[i.etiqueta] + 2);
		},
	},
	{
		nombre: "calibrateFromDay",
		ruta: "yields",
		procedimiento: "calibrateFromDay",
		permiso: "calibrarRendimiento",
		llamar: (i) => yieldsAs(i).calibrateFromDay({ date: DIA_CAL }),
		verificar: async (res) => {
			expect(res.totalCanalKg).toBe(100);
			expect(res.updated).toBe(1);
			expect(res.piezasPesadas).toBe(1);
			// 20 kg pesados / 100 kg de canal: el % de la receta pasó de 0.1 a 0.2
			const [r] = await db
				.select()
				.from(productTransformations)
				.where(eq(productTransformations.id, recetaCalId));
			expect(Number(r.yield_weight_ratio)).toBeCloseTo(0.2, 4);
		},
	},
	{
		nombre: "create (hoja)",
		ruta: "yields",
		procedimiento: "create",
		permiso: "hojasDespiece",
		llamar: (i) => yieldsAs(i).create(sheet),
		verificar: async (res) => {
			expect(typeof res.id).toBe("number");
			const [h] = await db
				.select()
				.from(yieldSheets)
				.where(eq(yieldSheets.id, res.id));
			expect(h).toBeDefined();
		},
	},
	{
		nombre: "update (hoja)",
		ruta: "yields",
		procedimiento: "update",
		permiso: "hojasDespiece",
		llamar: (i) => yieldsAs(i).update({ ...sheet, numCanales: 7, id: hojaId }),
		verificar: async (res) => {
			expect(res).toEqual({ id: hojaId });
			const [h] = await db
				.select()
				.from(yieldSheets)
				.where(eq(yieldSheets.id, hojaId));
			expect(h.num_canales).toBe(7);
		},
	},
	{
		nombre: "delete (hoja)",
		ruta: "yields",
		procedimiento: "delete",
		permiso: "hojasDespiece",
		llamar: async (i) => {
			const [h] = await db
				.insert(yieldSheets)
				.values({
					num_canales: 1,
					kg_comprado: "1.000",
					user_uid: "u-admin",
				} as any)
				.returning({ id: yieldSheets.id });
			hojaBorradaId = h.id;
			return yieldsAs(i).delete({ id: h.id });
		},
		verificar: async (res) => {
			expect(res).toEqual({ success: true });
			// la hoja ya no existe
			const filas = await db
				.select()
				.from(yieldSheets)
				.where(eq(yieldSheets.id, hojaBorradaId));
			expect(filas.length).toBe(0);
		},
	},
];

// Tabla esperada, escrita a mano (no derivada de PERMISOS) para que un cambio
// accidental en permissions.ts rompa la prueba.
const ESPERADO: Record<Permiso, Rol[]> = {
	guardarCompras: ["admin", "almacen", "cajero"],
	cedis: ["admin", "almacen", "cajero"],
	compraProveedor: ["admin", "almacen", "cajero"],
	registrarCanal: ["admin", "almacen"],
	calibrarRendimiento: ["admin"],
	hojasDespiece: ["admin"],
	leerOperativo: ["admin", "almacen", "cajero"],
};

/** ¿Debe pasar? Roles estrictos (I-1): solo admin, almacen y cajero. Vacío,
 * undefined, null, 'user' y cualquier otro valor se deniegan (fail-closed). */
const debePasar = (permiso: Permiso, rol: string | null | undefined) =>
	typeof rol === "string" && ESPERADO[permiso].includes(rol as Rol);

describe("permisos por rol (P30-4 relajado)", () => {
	it("la tabla de PERMISOS es la acordada", () => {
		expect(Object.keys(PERMISOS).sort()).toEqual(Object.keys(ESPERADO).sort());
		for (const [permiso, roles] of Object.entries(ESPERADO)) {
			expect([...PERMISOS[permiso as Permiso]]).toEqual(roles);
		}
	});

	it("makeUser sin rol (undefined) no crea un admin", () => {
		expect(makeUser("a").role).toBe("admin");
		expect(makeUser("a", undefined).role).toBeUndefined();
	});

	for (const accion of ACCIONES) {
		describe(accion.nombre, () => {
			for (const i of IDENTIDADES) {
				const pasa = debePasar(accion.permiso, i.rol);
				it(`${i.etiqueta}: ${pasa ? "se ejecuta con éxito" : "FORBIDDEN"}`, async () => {
					if (pasa) {
						const res = await accion.llamar(i); // si lanza, la prueba falla
						await accion.verificar(res, i);
					} else {
						expect(await codigo(() => accion.llamar(i))).toBe("FORBIDDEN");
					}
				});
			}
			it("sin sesión: UNAUTHORIZED", async () => {
				const anon: any =
					accion.ruta === "products"
						? createCallerFactory(productsRouter)({ user: null })
						: createCallerFactory(yieldsRouter)({ user: null });
				expect(await codigo(() => anon[accion.procedimiento]({}))).toBe(
					"UNAUTHORIZED",
				);
			});
		});
	}

	it("servidor y UI coinciden: puede() == guard de cada acción, para todos los roles", async () => {
		for (const accion of ACCIONES) {
			for (const i of IDENTIDADES) {
				// Para esta paridad no importa el éxito: solo si el guard bloquea.
				const c = await codigo(() => accion.llamar(i));
				expect(c === "FORBIDDEN").toBe(!puede(i.rol, accion.permiso));
			}
		}
	});

	it("cada procedimiento con permiso en PERMISOS está en la matriz", () => {
		const cubiertos = new Set(ACCIONES.map((a) => a.permiso));
		expect([...cubiertos].sort() as string[]).toEqual(
			Object.keys(PERMISOS).sort(),
		);
	});
});
