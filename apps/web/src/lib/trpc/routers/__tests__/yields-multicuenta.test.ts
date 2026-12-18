import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { createTestDb, makeUser, SCHEMA_DDL } from "./helpers";

const { pg, db } = createTestDb();
// Igual que en los otros tests de yields: se adapta execute (PGlite devuelve
// { rows }) también dentro de las transacciones.
const appDb = Object.create(db);
appDb.execute = async (q: any) => (await db.execute(q)).rows;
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
const {
	channelPurchases,
	inventoryTransactions,
	products,
	productTransformations,
	yieldSheets,
} = await import("@/lib/db/schema");

// Cada persona entra con su propia cuenta (Beto, confirmado).
type Rol = "admin" | "almacen" | "cajero";
const cuenta = (id: string, role: Rol) => ({ user: makeUser(id, role) });
const admin = createCallerFactory(yieldsRouter)(
	cuenta("cuenta-admin", "admin"),
);
const almacen = createCallerFactory(yieldsRouter)(
	cuenta("cuenta-almacen", "almacen"),
);
const cajero = createCallerFactory(yieldsRouter)(
	cuenta("cuenta-cajero", "cajero"),
);
const cajero2 = createCallerFactory(yieldsRouter)(
	cuenta("cuenta-cajero2", "cajero"),
);
const almacenProducts = createCallerFactory(productsRouter)(
	cuenta("cuenta-almacen", "almacen"),
);

const ids: Record<string, number> = {};

async function stock(nombre: string) {
	const [p] = await db
		.select()
		.from(products)
		.where(eq(products.id, ids[nombre]));
	return { piezas: p.stock_pieces ?? 0, kg: Number(p.stock_kg) };
}

async function comprasDelDia(date: string) {
	return db
		.select()
		.from(channelPurchases)
		.where(eq(channelPurchases.purchase_date, date))
		.orderBy(channelPurchases.id);
}

async function fechaRegistro() {
	const res = await db.execute(
		sql`select created_at::date::text as d from inventory_transactions order by id desc limit 1`,
	);
	const rows = Array.isArray(res)
		? (res as { d: string }[])
		: ((res as unknown as { rows?: { d: string }[] }).rows ?? []);
	return String(rows[0]?.d);
}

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
	// El catálogo lo creó el admin: todos los productos llevan su user_uid.
	const crear = async (name: string, extra: Record<string, unknown> = {}) => {
		const [p] = await db
			.insert(products)
			.values({ name, user_uid: "cuenta-admin", ...extra } as any)
			.returning({ id: products.id });
		ids[name] = p.id;
	};
	await crear("Canal Americano", {
		is_parent_product: true,
		avg_weight_per_piece_kg: "50",
	});
	await crear("Canal Nacional Lado Lomo", { is_parent_product: true });
	await crear("Canal Nacional Lado Espilomo", { is_parent_product: true });
	await crear("PIEZA PROVEEDOR", { category: "Compra", stock_pieces: 0 });
	await crear("OTRA PIEZA", { category: "Compra", stock_pieces: 0 });
});
afterAll(async () => {
	await pg.close();
});

describe("multi-cuenta: compras del día e inventario de canales", () => {
	const DIA = "2026-11-02";

	it("cajero guarda la compra del día → admin la ve y el inventario de canales se actualiza", async () => {
		const res = await cajero.savePurchases({
			expectedVersion: (await admin.purchaseDay({ date: DIA })).version,
			date: DIA,
			rows: [
				{
					supplier: "Prov Cajero",
					canales: 5,
					kg: 250,
					americano: 3,
					nacional: 2,
				} as any,
			],
		});
		expect(res).toMatchObject({ success: true, count: 1 });

		const vistaAdmin = await admin.purchasesByDate({ date: DIA });
		expect(vistaAdmin.map((r) => r.supplier)).toEqual(["Prov Cajero"]);
		expect(vistaAdmin[0].americano).toBe(3);
		expect(await admin.purchaseDates()).toContain(DIA);
		expect((await admin.latestPurchase())?.supplier).toBe("Prov Cajero");

		// Inventario de canales del catálogo del admin
		expect((await stock("Canal Americano")).piezas).toBe(3);
		expect((await stock("Canal Nacional Lado Lomo")).piezas).toBe(2);
		expect((await stock("Canal Nacional Lado Espilomo")).piezas).toBe(2);

		// Auditoría: el renglón guarda quién lo capturó
		const [fila] = await comprasDelDia(DIA);
		expect(fila.user_uid).toBe("cuenta-cajero");
	});

	it("otro cajero ve la compra y, al re-guardarla, reemplaza el día completo (sin duplicar)", async () => {
		expect((await cajero2.purchasesByDate({ date: DIA })).length).toBe(1);
		await cajero2.savePurchases({
			expectedVersion: (await admin.purchaseDay({ date: DIA })).version,
			date: DIA,
			rows: [
				{
					supplier: "Prov Cajero",
					canales: 6,
					kg: 300,
					americano: 4,
					nacional: 2,
				} as any,
			],
		});
		const filas = await comprasDelDia(DIA);
		expect(filas.length).toBe(1);
		expect(filas[0].user_uid).toBe("cuenta-cajero2"); // último que guardó
		expect((await admin.purchasesByDate({ date: DIA }))[0].americano).toBe(4);
		expect((await stock("Canal Americano")).piezas).toBe(4);
	});

	it("la compra de un día no toca otros días", async () => {
		await almacen.savePurchases({
			expectedVersion: (await admin.purchaseDay({ date: "2026-11-03" }))
				.version,
			date: "2026-11-03",
			rows: [{ supplier: "Otro día", canales: 1, kg: 50, americano: 1 } as any],
		});
		expect((await comprasDelDia(DIA)).length).toBe(1);
		expect((await comprasDelDia("2026-11-03")).length).toBe(1);
	});
});

describe("multi-cuenta: verificación CEDIS", () => {
	const DIA = "2026-11-05";

	it("almacén agrega proveedor, cajero lo ve, y admin verifica un renglón capturado por cajero", async () => {
		const { id } = await cajero.addCedisSupplier({
			date: DIA,
			supplier: "Prov CEDIS",
		});
		const dia = await almacen.cedisDay({ date: DIA });
		expect(dia.rows.map((r) => r.supplier)).toContain("Prov CEDIS");
		expect(
			(await admin.cedisDay({ date: DIA })).rows.map((r) => r.id),
		).toContain(id);

		const res = await almacen.saveCedis({
			rows: [{ id, mode: "total", totalKg: 120, totalCanales: 4 }],
		});
		expect(res).toMatchObject({ success: true, count: 1 });
		const [fila] = await db
			.select()
			.from(channelPurchases)
			.where(eq(channelPurchases.id, id));
		expect(Number(fila.verified_kg)).toBe(120);
		expect(fila.verified_canales).toBe(4);
		// La verificación no cambia quién registró el renglón
		expect(fila.user_uid).toBe("cuenta-cajero");
		expect(
			(await cajero.cedisDay({ date: DIA })).rows.find((r) => r.id === id)
				?.detail.totalKg,
		).toBe(120);
	});

	it("saveCedis con un id inexistente no lo cuenta como guardado", async () => {
		const res = await admin.saveCedis({
			rows: [{ id: 999999, mode: "total", totalKg: 10, totalCanales: 1 }],
		});
		expect(res).toEqual({ success: true, count: 0 });
	});
});

describe("multi-cuenta: compra a proveedor", () => {
	it("almacén y cajero registran sobre productos creados por el admin", async () => {
		const antes = await stock("PIEZA PROVEEDOR");
		const r1 = await almacen.recordSupplierPurchase({
			date: "2026-11-06",
			supplier: "Prov",
			items: [{ productId: ids["PIEZA PROVEEDOR"], pieces: 4, kg: 8 }],
		});
		expect(r1).toEqual({ success: true, count: 1 });
		const r2 = await cajero.recordSupplierPurchase({
			date: "2026-11-06",
			supplier: "Prov",
			items: [{ productId: ids["PIEZA PROVEEDOR"], pieces: 1, kg: 2 }],
		});
		expect(r2).toEqual({ success: true, count: 1 });
		const despues = await stock("PIEZA PROVEEDOR");
		expect(despues.piezas).toBe(antes.piezas + 5);
		expect(despues.kg).toBe(antes.kg + 10);

		// El admin ve el historial y los productos de proveedor
		// El historial filtra por la fecha de registro (created_at), no por la
		// fecha capturada.
		const hoy = await fechaRegistro();
		const hist = await admin.supplierPurchaseHistory({ date: hoy });
		expect(hist.filter((h) => h.name === "PIEZA PROVEEDOR").length).toBe(2);
		expect((await cajero.supplierProducts()).map((p) => p.name)).toContain(
			"PIEZA PROVEEDOR",
		);
	});

	it("producto inexistente: falla explícito y no aplica nada (ni lo válido)", async () => {
		const antes = await stock("OTRA PIEZA");
		const txAntes = (await db.select().from(inventoryTransactions)).length;
		const code = await codigo(() =>
			almacen.recordSupplierPurchase({
				date: "2026-11-07",
				items: [
					{ productId: ids["OTRA PIEZA"], pieces: 2, kg: 3 },
					{ productId: 999999, pieces: 1, kg: 1 },
				],
			}),
		);
		expect(code).toBe("NOT_FOUND");
		expect(await stock("OTRA PIEZA")).toEqual(antes);
		expect((await db.select().from(inventoryTransactions)).length).toBe(
			txAntes,
		);
	});

	it("solo productos inexistentes: tampoco reporta éxito", async () => {
		await expect(
			cajero.recordSupplierPurchase({
				date: "2026-11-07",
				items: [{ productId: 999998, pieces: 1, kg: 1 }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("multi-cuenta: calibración, hojas y Despiece", () => {
	it("admin calibra con la compra que capturó el cajero", async () => {
		const DIA = "2026-11-10";
		await cajero.savePurchases({
			expectedVersion: (await admin.purchaseDay({ date: DIA })).version,
			date: DIA,
			rows: [{ supplier: "Prov", canales: 2, kg: 100, americano: 2 } as any],
		});
		const [lomo] = await db
			.insert(products)
			.values({ name: "LOMO CAL", user_uid: "cuenta-admin" } as any)
			.returning({ id: products.id });
		const [receta] = await db
			.insert(productTransformations)
			.values({
				parent_product_id: ids["Canal Americano"],
				child_product_id: lomo.id,
				yield_quantity_pieces: "1",
				yield_weight_ratio: "0.1000",
				transformation_type: "BASE",
				is_variant: false,
				is_active: true,
			})
			.returning({ id: productTransformations.id });
		await pg.exec(`
			INSERT INTO customers (id, name, user_uid) VALUES (9201, 'C', 'cuenta-admin');
			INSERT INTO orders (id, customer_id, user_uid, created_at)
				VALUES (9201, 9201, 'cuenta-cajero', '${DIA} 12:00:00+00');
			INSERT INTO order_items (order_id, product_id, quantity_kg, status)
				VALUES (9201, ${lomo.id}, 20, 'PESADO');
		`);
		const res = await admin.calibrateFromDay({ date: DIA });
		expect(res.totalCanalKg).toBe(100);
		const [r] = await db
			.select()
			.from(productTransformations)
			.where(eq(productTransformations.id, receta.id));
		expect(Number(r.yield_weight_ratio)).toBeCloseTo(0.2, 4);
	});

	it("las hojas de rendimiento se listan y se leen entre cuentas", async () => {
		const { id } = await admin.create({
			numCanales: 1,
			kgComprado: 10,
			items: [{ productName: "X", pieces: 1, kgTotal: 5 }],
		});
		expect((await cajero.list()).map((s) => s.id)).toContain(id);
		expect(await almacen.get({ id })).not.toBeNull();
		expect((await cajero.byProvider()).length).toBeGreaterThan(0);
		const [h] = await db
			.select()
			.from(yieldSheets)
			.where(eq(yieldSheets.id, id));
		expect(h.user_uid).toBe("cuenta-admin"); // auditoría
	});

	it("almacén registra compra de canal en Despiece sobre el catálogo del admin", async () => {
		const antes = (await stock("Canal Americano")).piezas;
		const res = await almacenProducts.registerChannelPurchase({
			purchaseMode: "CANAL_COMPLETO",
			qtyAmericano: 1,
			totalWeightKg: 50,
			supplier: "Prov Despiece",
		});
		expect(res.success).toBe(true);
		expect(res.allocations.length).toBe(1);
		expect((await stock("Canal Americano")).piezas).toBe(antes + 2);
		const [fila] = await db
			.select()
			.from(channelPurchases)
			.where(
				and(
					eq(channelPurchases.supplier, "Prov Despiece"),
					eq(channelPurchases.user_uid, "cuenta-almacen"),
				),
			);
		expect(fila).toBeDefined();
		// y el admin la ve en la compra del día
		const hoy = String(fila.purchase_date);
		expect(
			(await admin.purchasesByDate({ date: hoy })).map((r) => r.supplier),
		).toContain("Prov Despiece");
	});
});

const rolUser = createCallerFactory(yieldsRouter)({
	user: makeUser("cuenta-user", "user"),
});
const rolInvitado = createCallerFactory(yieldsRouter)({
	user: makeUser("cuenta-invitado", "invitado"),
});

describe("concurrencia optimista en savePurchases (CCB I-1)", () => {
	const DIA = "2026-11-20";
	const fila = (supplier: string, americano: number) =>
		({
			supplier,
			canales: americano,
			kg: americano * 50,
			americano,
		}) as any;

	it("día vacío: dos cuentas cargan la misma versión; la primera guarda y la segunda recibe CONFLICT", async () => {
		const a = await cajero.purchaseDay({ date: DIA });
		const b = await cajero2.purchaseDay({ date: DIA });
		expect(a.rows).toEqual([]);
		expect(a.version).toBe(b.version);
		expect(a.version.length).toBeGreaterThan(0);

		const guardado = await cajero.savePurchases({
			date: DIA,
			expectedVersion: a.version,
			rows: [fila("Prov A", 2)],
		});
		// El guardado devuelve la nueva versión, distinta de la del día vacío.
		expect(guardado.version).not.toBe(a.version);
		expect((await admin.purchaseDay({ date: DIA })).version).toBe(
			guardado.version,
		);

		const err = await codigo(() =>
			cajero2.savePurchases({
				date: DIA,
				expectedVersion: b.version,
				rows: [fila("Prov B", 1)],
			}),
		);
		expect(err).toBe("CONFLICT");
		expect((await comprasDelDia(DIA)).map((r) => r.supplier)).toEqual([
			"Prov A",
		]);
	});

	it("usuario A y usuario B cargan el mismo día; A guarda; B con la versión vieja recibe CONFLICT y lo de A queda intacto; tras recargar, B guarda", async () => {
		const a = await cajero.purchaseDay({ date: DIA });
		const b = await almacen.purchaseDay({ date: DIA });
		expect(a.version).toBe(b.version);

		const guardadoA = await cajero.savePurchases({
			date: DIA,
			expectedVersion: a.version,
			rows: [fila("Prov A", 2), fila("Prov A2", 3)],
		});
		const antes = await comprasDelDia(DIA);
		const stockAntes = await stock("Canal Americano");

		let mensaje = "";
		try {
			await almacen.savePurchases({
				date: DIA,
				expectedVersion: b.version,
				rows: [],
			});
		} catch (e) {
			mensaje = (e as any).message;
			expect((e as any).code).toBe("CONFLICT");
		}
		expect(mensaje).toContain("Otro usuario modificó las compras de este día");
		// Nada se borró ni cambió: ni los renglones ni el stock de canales.
		expect(await comprasDelDia(DIA)).toEqual(antes);
		expect(await stock("Canal Americano")).toEqual(stockAntes);

		// B recarga: obtiene la versión nueva y ya puede guardar.
		const recarga = await almacen.purchaseDay({ date: DIA });
		expect(recarga.version).toBe(guardadoA.version);
		expect(recarga.rows.map((r) => r.supplier)).toEqual(["Prov A", "Prov A2"]);
		const guardadoB = await almacen.savePurchases({
			date: DIA,
			expectedVersion: recarga.version,
			rows: [fila("Prov A", 2), fila("Prov A2", 3), fila("Prov B", 1)],
		});
		expect(guardadoB.count).toBe(3);
		expect((await comprasDelDia(DIA)).map((r) => r.supplier)).toEqual([
			"Prov A",
			"Prov A2",
			"Prov B",
		]);
		// Y la misma pantalla puede volver a guardar con la versión devuelta.
		const otra = await almacen.savePurchases({
			date: DIA,
			expectedVersion: guardadoB.version,
			rows: [fila("Prov A", 2)],
		});
		expect(otra.count).toBe(1);
	});

	it("un proveedor agregado desde CEDIS por otra cuenta invalida la versión cargada (sonda P1 de CCB)", async () => {
		const D = "2026-11-21";
		await cajero.savePurchases({
			date: D,
			expectedVersion: (await cajero.purchaseDay({ date: D })).version,
			rows: [fila("Prov A", 2)],
		});
		const cargado = await cajero2.purchaseDay({ date: D });
		await almacen.addCedisSupplier({ date: D, supplier: "B-desde-CEDIS" });
		const err = await codigo(() =>
			cajero2.savePurchases({
				date: D,
				expectedVersion: cargado.version,
				rows: [fila("Prov A", 2)],
			}),
		);
		expect(err).toBe("CONFLICT");
		expect((await comprasDelDia(D)).map((r) => r.supplier)).toEqual([
			"Prov A",
			"B-desde-CEDIS",
		]);
	});

	it("la verificación CEDIS de otra cuenta también cambia la versión", async () => {
		const D = "2026-11-21";
		const cargado = await cajero2.purchaseDay({ date: D });
		const id = (await comprasDelDia(D))[0].id;
		await almacen.saveCedis({
			rows: [{ id, mode: "total", totalKg: 90, totalCanales: 2 }],
		});
		const err = await codigo(() =>
			cajero2.savePurchases({
				date: D,
				expectedVersion: cargado.version,
				rows: [fila("Prov A", 2)],
			}),
		);
		expect(err).toBe("CONFLICT");
		const [f] = await comprasDelDia(D);
		expect(Number(f.verified_kg)).toBe(90);
	});

	it("guardar sin versión se rechaza (no se puede saltar el control)", async () => {
		const err = await codigo(() =>
			cajero.savePurchases({ date: "2026-11-22", rows: [] } as any),
		);
		expect(err).toBe("BAD_REQUEST");
	});
});

describe("lecturas compartidas de yields.ts cerradas a roles no operativos (CCB I-3)", () => {
	const D = "2026-11-21";
	let hojaId = 0;
	beforeAll(async () => {
		const [h] = await db
			.insert(yieldSheets)
			.values({
				sheet_date: D,
				num_canales: 1,
				kg_comprado: "50",
				user_uid: "cuenta-admin",
			} as any)
			.returning({ id: yieldSheets.id });
		hojaId = h.id;
	});

	const lecturas = (c: any): [string, () => Promise<unknown>][] => [
		["list", () => c.list()],
		["purchaseDates", () => c.purchaseDates()],
		["purchasesByDate", () => c.purchasesByDate({ date: D })],
		["purchaseDay", () => c.purchaseDay({ date: D })],
		["cedisDay", () => c.cedisDay({ date: D })],
		["supplierProducts", () => c.supplierProducts()],
		["supplierPurchaseHistory", () => c.supplierPurchaseHistory({ date: D })],
		["latestPurchase", () => c.latestPurchase()],
		["cierre", () => c.cierre({ date: D })],
		["byProvider", () => c.byProvider()],
		["get", () => c.get({ id: hojaId })],
	];

	for (const [etiqueta, c] of [
		["user", rolUser],
		["invitado", rolInvitado],
	] as const) {
		it(`rol "${etiqueta}" recibe FORBIDDEN en las lecturas compartidas`, async () => {
			for (const [nombre, fn] of lecturas(c)) {
				expect([nombre, await codigo(fn)]).toEqual([nombre, "FORBIDDEN"]);
			}
		});
	}

	for (const [etiqueta, c] of [
		["admin", admin],
		["almacen", almacen],
		["cajero", cajero],
	] as const) {
		it(`rol "${etiqueta}" sigue leyendo las lecturas compartidas`, async () => {
			for (const [nombre, fn] of lecturas(c)) {
				expect([nombre, await codigo(fn)]).toEqual([nombre, null]);
			}
		});
	}
});
