import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ilike, sql } from "drizzle-orm";
import { z } from "zod/v4";
import { db } from "@/lib/db";
import {
	channelPurchases,
	inventoryTransactions,
	products,
	productTransformations,
	yieldSheetItems,
	yieldSheets,
} from "@/lib/db/schema";
import {
	sqlOpenOrder,
	sqlRealKgItem,
	sqlUnsatisfiedItem,
} from "@/lib/orders/demand-sql";
import { despieceRecipeFilter } from "@/lib/recipes/effective-recipes";
import {
	calibrarProcedure,
	cedisProcedure,
	compraProveedorProcedure,
	comprasProcedure,
	hojasProcedure,
	lecturaOperativaProcedure,
	protectedProcedure,
	router,
} from "../init";

const itemInput = z.object({
	productId: z.number().nullable().optional(),
	productName: z.string().min(1),
	pieces: z.number().int().min(0).default(0),
	kgTotal: z.number().min(0).default(0),
	weighed: z.boolean().default(false),
	sortOrder: z.number().int().default(0),
});

const sheetInput = z.object({
	sheetDate: z.string().optional(),
	numCanales: z.number().int().min(0).default(0),
	kgComprado: z.number().min(0).default(0),
	supplier: z.string().optional(),
	notes: z.string().optional(),
	items: z.array(itemInput),
});

// Datos compartidos del negocio (multi-cuenta, hallazgo I-2 del PR #40).
// Cada cajero y cada persona de almacén entra con su propia cuenta (confirmado
// por Beto), así que las compras del día, la verificación CEDIS, el inventario
// de canales y las compras a proveedor NO se aíslan por la cuenta que los
// capturó. `channel_purchases.user_uid` y `yield_sheets.user_uid` se siguen
// escribiendo con el id de quien registró o guardó por última vez, solo como
// dato de auditoría: ninguna lectura ni actualización de negocio filtra por él.

// Mapea cuántos canales de cada tipo deja una compra: 1 cerdo americano = 1
// CANAL AMERICANO (canal completo); 1 cerdo nacional = 1 lado Lomo + 1 lado
// Espilomo. Devuelve cuántos "comprados" corresponden al nombre del canal.

/** Normaliza db.execute: postgres-js (producción) devuelve un array; PGlite, { rows }. */
function executeRows<T>(res: unknown): T[] {
	if (Array.isArray(res)) return res as T[];
	if (res && typeof res === "object" && "rows" in res) {
		return ((res as { rows?: T[] }).rows ?? []) as T[];
	}
	return [];
}

function purchasedForCanal(name: string, amer: number, nac: number): number {
	const n = name.toUpperCase();
	if (n.includes("AMERICANO")) return amer;
	if (n.includes("NACIONAL")) return nac; // Lomo y Espilomo, 1 c/u por cerdo
	return 0; // POLINESIO / canal genérico: aún no se compra por tipo
}

// Tipo de la transacción de Drizzle (el parámetro del callback de db.transaction)
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Recalcula el stock de los canales: comprado (todas las fechas) − despiezado.
// Idempotente: hace SET, no incrementa, así re-guardar una compra no duplica.
// Sin filtro por usuario: suma las compras de todas las cuentas y actualiza
// los canales del catálogo compartido.
async function syncCanalStock(tx: Tx): Promise<void> {
	const totRows = (await tx.execute(sql`
		SELECT COALESCE(SUM(qty_americano),0)::int AS amer,
		       COALESCE(SUM(qty_nacional),0)::int AS nac
		FROM channel_purchases
	`)) as unknown as { amer: number; nac: number }[];
	const amer = Number(totRows?.[0]?.amer ?? 0);
	const nac = Number(totRows?.[0]?.nac ?? 0);

	const canalProds = await tx
		.select({
			id: products.id,
			name: products.name,
			avg: products.avg_weight_per_piece_kg,
		})
		.from(products)
		.where(
			and(eq(products.is_parent_product, true), ilike(products.name, "CANAL%")),
		);
	if (canalProds.length === 0) return;

	const usedRows = (await tx.execute(sql`
		SELECT product_id AS pid, COALESCE(SUM(-quantity_change_pieces),0)::int AS used
		FROM inventory_transactions
		WHERE transaction_type = 'DESPIECE'
		GROUP BY product_id
	`)) as unknown as { pid: number; used: number }[];
	const usedMap = new Map(
		usedRows.map((r) => [Number(r.pid), Number(r.used) || 0]),
	);

	for (const c of canalProds) {
		const purchased = purchasedForCanal(c.name, amer, nac);
		const used = usedMap.get(c.id) ?? 0;
		const stock = purchased - used;
		const avg = Number(c.avg ?? 0);
		await tx
			.update(products)
			.set({ stock_pieces: stock, stock_kg: (stock * avg).toFixed(3) })
			.where(eq(products.id, c.id));
	}
}

// ── Concurrencia optimista de la compra del día (PR #42, revisión CCB I-1) ──
// savePurchases reemplaza TODOS los renglones del día (de todas las cuentas).
// Para que una pantalla abierta con datos viejos no borre lo que otra cuenta
// agregó o cambió mientras tanto, al cargar el día el servidor entrega una
// "versión" (firma determinista de los renglones guardados de esa fecha) y al
// guardar exige esa versión: si cambió, responde CONFLICT sin tocar nada.
type FilaCompra = typeof channelPurchases.$inferSelect;

/** Ejecutor de consultas: la conexión normal o una transacción. */
type DbOrTx = typeof db | Tx;

function estable(v: unknown): string {
	if (v === null || v === undefined) return "null";
	if (Array.isArray(v)) return `[${v.map(estable).join(",")}]`;
	if (typeof v === "object") {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${estable(o[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v);
}

/**
 * Firma determinista del estado guardado de un día. Incluye el id y todos los
 * campos de negocio de cada renglón, así cambia si otra cuenta agrega,
 * modifica (también la verificación CEDIS) o borra renglones. Un día vacío
 * tiene su propia firma fija.
 */
export function versionComprasDia(date: string, rows: FilaCompra[]): string {
	const canon = [...rows]
		.sort((a, b) => a.id - b.id)
		.map((r) => [
			r.id,
			r.supplier ?? null,
			r.qty_americano ?? 0,
			r.qty_nacional ?? 0,
			r.num_medias ?? 0,
			Number(r.total_kg ?? 0),
			r.price_per_kg == null ? null : Number(r.price_per_kg),
			r.verified_canales ?? null,
			r.verified_kg == null ? null : Number(r.verified_kg),
			estable(r.cedis_detail ?? null),
		]);
	return createHash("sha256")
		.update(estable([date, canon]))
		.digest("hex")
		.slice(0, 32);
}

async function filasComprasDia(q: DbOrTx, date: string): Promise<FilaCompra[]> {
	return q
		.select()
		.from(channelPurchases)
		.where(eq(channelPurchases.purchase_date, date))
		.orderBy(channelPurchases.id);
}

/** Forma que consume la pantalla de Compra del día. */
function mapCompraDia(r: FilaCompra) {
	return {
		id: r.id,
		supplier: r.supplier ?? "",
		canales: r.num_medias,
		kg: Number(r.total_kg),
		precio: r.price_per_kg != null ? Number(r.price_per_kg) : 0,
		americano: r.qty_americano,
		nacional: r.qty_nacional,
		verifCanales:
			(r as any).verified_canales != null
				? Number((r as any).verified_canales)
				: 0,
		verifKg:
			(r as any).verified_kg != null ? Number((r as any).verified_kg) : 0,
	};
}

export const yieldsRouter = router({
	// Lista de hojas recientes con totales
	list: lecturaOperativaProcedure.input(z.void()).query(async () => {
		const sheets = await db
			.select()
			.from(yieldSheets)
			.orderBy(desc(yieldSheets.id))
			.limit(50);

		const result = [];
		for (const s of sheets) {
			const items = await db
				.select()
				.from(yieldSheetItems)
				.where(eq(yieldSheetItems.sheet_id, s.id));
			const totalKg = items.reduce((a, i) => a + Number(i.kg_total), 0);
			const totalPiezas = items.reduce((a, i) => a + (i.pieces ?? 0), 0);
			result.push({
				id: s.id,
				sheetDate: s.sheet_date,
				numCanales: s.num_canales,
				kgComprado: Number(s.kg_comprado),
				supplier: (s as any).supplier as string | null,
				totalKg,
				totalPiezas,
				rendimiento:
					Number(s.kg_comprado) > 0
						? (totalKg / Number(s.kg_comprado)) * 100
						: 0,
			});
		}
		return result;
	}),

	// Fechas con compra registrada (para el selector de día)
	purchaseDates: lecturaOperativaProcedure.input(z.void()).query(async () => {
		const rows = await db
			.selectDistinct({ date: channelPurchases.purchase_date })
			.from(channelPurchases)
			.orderBy(desc(channelPurchases.purchase_date));
		return rows.map((r) => r.date).filter(Boolean) as string[];
	}),

	// Compra en pie de un día (renglones por proveedor)
	purchasesByDate: lecturaOperativaProcedure
		.input(z.object({ date: z.string() }))
		.query(async ({ input }) => {
			const rows = await filasComprasDia(db, input.date);
			return rows.map(mapCompraDia);
		}),

	// Compra del día con su versión (concurrencia optimista, CCB I-1).
	// La pantalla /admin/purchase carga aquí: recibe los renglones y la firma
	// del estado guardado, que luego manda como expectedVersion al guardar.
	purchaseDay: lecturaOperativaProcedure
		.input(z.object({ date: z.string() }))
		.query(async ({ input }) => {
			const rows = await filasComprasDia(db, input.date);
			return {
				rows: rows.map(mapCompraDia),
				version: versionComprasDia(input.date, rows),
			};
		}),

	// Verificación CEDIS de un día: por proveedor, peso canal×canal o total.
	// Devuelve también el total pesado del día (para la reconciliación del Lote).
	cedisDay: lecturaOperativaProcedure
		.input(z.object({ date: z.string() }))
		.query(async ({ input }) => {
			const rowsRaw = await db
				.select()
				.from(channelPurchases)
				.where(eq(channelPurchases.purchase_date, input.date))
				.orderBy(channelPurchases.id);

			const rows = rowsRaw
				.filter((r) => (r.supplier ?? "").trim().length > 0)
				.map((r) => {
					const enPieKg = Number(r.total_kg) || 0;
					const precio = r.price_per_kg != null ? Number(r.price_per_kg) : 0;
					const detail =
						(r.cedis_detail as {
							mode?: "canal" | "total";
							tara?: number;
							weights?: number[];
							totalKg?: number;
							totalCanales?: number;
						} | null) ?? null;
					return {
						id: r.id,
						supplier: r.supplier ?? "",
						americano: r.qty_americano ?? 0,
						nacional: r.qty_nacional ?? 0,
						unidades: (r.qty_americano ?? 0) + (r.qty_nacional ?? 0),
						enPieKg,
						costo: enPieKg * precio,
						detail: {
							mode: detail?.mode ?? "canal",
							tara: detail?.tara ?? 0,
							weights: Array.isArray(detail?.weights) ? detail.weights : [],
							totalKg: detail?.totalKg ?? 0,
							totalCanales: detail?.totalCanales ?? 0,
						},
					};
				});

			// Total pesado del día: kg producido/pesado (PRODUCCION/PESAJE positivos)
			const weighed = (await db.execute(sql`
				SELECT COALESCE(SUM(quantity_change_kg),0) AS kg
				FROM inventory_transactions it
				JOIN products p ON p.id = it.product_id
				WHERE it.created_at::date = ${input.date}
				  AND it.transaction_type IN ('PRODUCCION','PESAJE')
				  AND COALESCE(it.quantity_change_kg,0) > 0
			`)) as unknown as { kg: string | number }[];
			const weighedKg = Number(weighed[0]?.kg ?? 0) || 0;

			return { rows, weighedKg };
		}),

	// Agrega un proveedor al día directamente desde CEDIS (sin pasar por la
	// Compra del día). Crea un renglón de channel_purchases con solo el nombre;
	// el peso en pie (para la merma) se completa luego en la Compra del día.
	addCedisSupplier: cedisProcedure
		.input(z.object({ date: z.string(), supplier: z.string().min(1) }))
		.output(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const [row] = await db
				.insert(channelPurchases)
				.values({
					supplier: input.supplier.trim(),
					purchase_date: input.date,
					user_uid: ctx.user.id,
				})
				.returning({ id: channelPurchases.id });
			return { id: row.id };
		}),

	// Guarda la verificación CEDIS: calcula verified_canales/_kg y persiste detalle.
	saveCedis: cedisProcedure
		.input(
			z.object({
				rows: z.array(
					z.object({
						id: z.number(),
						mode: z.enum(["canal", "total"]).default("canal"),
						tara: z.number().min(0).default(0),
						weights: z.array(z.number()).default([]),
						totalKg: z.number().min(0).default(0),
						totalCanales: z.number().int().min(0).default(0),
					}),
				),
			}),
		)
		.output(z.object({ success: z.boolean(), count: z.number() }))
		.mutation(async ({ input }) => {
			let count = 0;
			for (const r of input.rows) {
				const verifCanales =
					r.mode === "total" ? r.totalCanales : r.weights.length;
				const verifKg =
					r.mode === "total"
						? r.totalKg
						: r.weights.reduce((a, b) => a + (Number(b) || 0), 0);
				const updated = await db
					.update(channelPurchases)
					.set({
						verified_canales: verifCanales > 0 ? verifCanales : null,
						verified_kg: verifKg > 0 ? verifKg.toFixed(3) : null,
						cedis_detail: {
							mode: r.mode,
							tara: r.tara,
							weights: r.weights,
							totalKg: r.totalKg,
							totalCanales: r.totalCanales,
						},
					})
					.where(eq(channelPurchases.id, r.id))
					.returning({ id: channelPurchases.id });
				if (updated.length > 0) count++;
			}
			return { success: true, count };
		}),

	// Guarda la compra en pie de un día: reemplaza los renglones de esa fecha
	savePurchases: comprasProcedure
		.input(
			z.object({
				date: z.string(),
				// Versión que devolvió purchaseDay al cargar el día (CCB I-1).
				// Obligatoria: sin ella no se puede saber si la pantalla está vieja.
				expectedVersion: z.string().min(1),
				rows: z.array(
					z.object({
						supplier: z.string().default(""),
						canales: z.number().int().min(0).default(0),
						kg: z.number().min(0).default(0),
						precio: z.number().min(0).default(0),
						americano: z.number().int().min(0).default(0),
						nacional: z.number().int().min(0).default(0),
						verifCanales: z.number().int().min(0).default(0),
						verifKg: z.number().min(0).default(0),
					}),
				),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			return db.transaction(async (tx) => {
				// Bloquea las escrituras sobre channel_purchases hasta el fin de
				// la transacción (addCedisSupplier, saveCedis,
				// registerChannelPurchase u otro savePurchases), para que nadie
				// inserte o cambie un renglón entre la comparación de versión y
				// el borrado. Las lecturas no se bloquean.
				await tx.execute(
					sql`LOCK TABLE channel_purchases IN SHARE ROW EXCLUSIVE MODE`,
				);
				const actual = await filasComprasDia(tx, input.date);
				if (versionComprasDia(input.date, actual) !== input.expectedVersion) {
					throw new TRPCError({
						code: "CONFLICT",
						message:
							"Otro usuario modificó las compras de este día mientras la tenías abierta. No se guardó nada para no borrar sus cambios: recarga el día y vuelve a capturar.",
					});
				}
				// Reemplaza los renglones del día de todas las cuentas (datos
				// compartidos). user_uid de los renglones nuevos = quien guarda.
				await tx
					.delete(channelPurchases)
					.where(eq(channelPurchases.purchase_date, input.date));
				const valid = input.rows.filter(
					(r) => r.supplier.trim() || r.canales > 0 || r.kg > 0,
				);
				if (valid.length > 0) {
					await tx.insert(channelPurchases).values(
						valid.map((r) => ({
							supplier: r.supplier.trim() || null,
							num_medias: r.canales,
							total_kg: r.kg.toFixed(3),
							price_per_kg: r.precio > 0 ? r.precio.toFixed(2) : null,
							qty_americano: r.americano,
							qty_nacional: r.nacional,
							verified_canales: r.verifCanales > 0 ? r.verifCanales : null,
							verified_kg: r.verifKg > 0 ? r.verifKg.toFixed(3) : null,
							purchase_date: input.date,
							user_uid: ctx.user.id,
						})),
					);
				}

				// La compra alimenta el inventario de canales (idempotente):
				// stock = total comprado − total despiezado. Así el módulo de
				// Despiece ve "canales disponibles" sin doble conteo al re-guardar.
				await syncCanalStock(tx);

				// Nueva versión del día para que la misma pantalla pueda volver
				// a guardar sin recargar.
				const nuevas = await filasComprasDia(tx, input.date);
				return {
					success: true,
					count: valid.length,
					version: versionComprasDia(input.date, nuevas),
				};
			});
		}),

	// ── PRODUCTOS DE PROVEEDOR (compra directa, no salen de un canal) ──
	// Lista los productos marcados como "Compra" (category='Compra'), con stock.
	supplierProducts: lecturaOperativaProcedure
		.input(z.void())
		.output(
			z.array(
				z.object({
					id: z.number(),
					name: z.string(),
					stockPieces: z.number(),
					stockKg: z.number(),
					sellableByWeight: z.boolean(),
					sellableByUnit: z.boolean(),
				}),
			),
		)
		.query(async () => {
			const rows = await db
				.select({
					id: products.id,
					name: products.name,
					stockPieces: products.stock_pieces,
					stockKg: products.stock_kg,
					byWeight: products.is_sellable_by_weight,
					byUnit: products.is_sellable_by_unit,
				})
				.from(products)
				.where(eq(products.category, "Compra"))
				.orderBy(products.name);
			return rows.map((r) => ({
				id: r.id,
				name: r.name,
				stockPieces: r.stockPieces ?? 0,
				stockKg: Number(r.stockKg) || 0,
				sellableByWeight: r.byWeight !== false,
				sellableByUnit: r.byUnit !== false,
			}));
		}),

	// Registra una compra de productos de proveedor: suma al inventario (piezas
	// y/o kg) y deja una transacción COMPRA por auditoría. No idempotente: cada
	// llamada AGREGA (igual que registrar una factura de compra).
	recordSupplierPurchase: compraProveedorProcedure
		.input(
			z.object({
				date: z.string(),
				supplier: z.string().optional(),
				items: z.array(
					z.object({
						productId: z.number(),
						pieces: z.number().min(0).default(0),
						kg: z.number().min(0).default(0),
						pricePerKg: z.number().min(0).optional(),
					}),
				),
			}),
		)
		.output(z.object({ success: z.boolean(), count: z.number() }))
		.mutation(async ({ input }) => {
			const valid = input.items.filter((it) => it.pieces > 0 || it.kg > 0);
			if (valid.length === 0) return { success: true, count: 0 };

			await db.transaction(async (tx) => {
				// Primero se comprueba que existan TODOS los productos. Si falta
				// alguno se aborta sin escribir nada (antes se saltaba en silencio
				// y aun así se respondía éxito).
				const faltantes: number[] = [];
				for (const it of valid) {
					const [prod] = await tx
						.select({ id: products.id })
						.from(products)
						.where(eq(products.id, it.productId))
						.limit(1);
					if (!prod) faltantes.push(it.productId);
				}
				if (faltantes.length > 0) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: `No se registró la compra: no existe el producto ${faltantes.join(", ")}. No se modificó el inventario.`,
					});
				}

				for (const it of valid) {
					const [prod] = await tx
						.select()
						.from(products)
						.where(eq(products.id, it.productId))
						.limit(1);
					if (!prod) {
						// No debería pasar: se validó arriba dentro de la misma transacción.
						throw new TRPCError({
							code: "NOT_FOUND",
							message: `No se registró la compra: no existe el producto ${it.productId}.`,
						});
					}

					await tx
						.update(products)
						.set({
							stock_pieces: (prod.stock_pieces ?? 0) + it.pieces,
							stock_kg: (Number(prod.stock_kg) + it.kg).toFixed(3),
							updated_at: new Date(),
						})
						.where(eq(products.id, it.productId));

					await tx.insert(inventoryTransactions).values({
						product_id: it.productId,
						quantity_change_pieces: it.pieces || null,
						quantity_change_kg: it.kg > 0 ? it.kg.toFixed(3) : null,
						transaction_type: "COMPRA",
						reference_id: null,
						notes: `Compra a proveedor${input.supplier ? ` ${input.supplier}` : ""} (${input.date})${it.pricePerKg ? ` · $${it.pricePerKg}/kg` : ""}`,
					});
				}
			});
			return { success: true, count: valid.length };
		}),

	// Historial de compras de proveedor de un día (transacciones COMPRA).
	supplierPurchaseHistory: lecturaOperativaProcedure
		.input(z.object({ date: z.string() }))
		.query(async ({ input }) => {
			const res = executeRows<{
				id: number;
				name: string;
				pieces: number | null;
				kg: string | null;
				notes: string | null;
				created_at: string;
			}>(
				await db.execute(sql`
				SELECT it.id, p.name, it.quantity_change_pieces AS pieces,
				       it.quantity_change_kg AS kg, it.notes, it.created_at
				FROM inventory_transactions it
				JOIN products p ON p.id = it.product_id
				WHERE it.transaction_type = 'COMPRA'
				  AND it.reference_id IS NULL
				  AND it.created_at::date = ${input.date}
				ORDER BY it.created_at DESC
			`),
			);
			return res.map((r) => ({
				id: Number(r.id),
				name: r.name,
				pieces: Number(r.pieces) || 0,
				kg: Number(r.kg) || 0,
				notes: r.notes ?? "",
				createdAt: r.created_at,
			}));
		}),

	// Última compra de canales registrada (para auto-rellenar la hoja)
	latestPurchase: lecturaOperativaProcedure.input(z.void()).query(async () => {
		const [p] = await db
			.select()
			.from(channelPurchases)
			.orderBy(desc(channelPurchases.id))
			.limit(1);
		if (!p) return null;
		return {
			numMedias: p.num_medias,
			kgComprado: Number(p.total_kg),
			supplier: (p.supplier as string | null) ?? null,
			date: p.purchase_date,
		};
	}),

	// Historial de pesajes de producción por pieza (desde inventory_transactions
	// tipo PRODUCCION). Cada pesaje es una columna; se acumula un total. Sirve
	// para pesar lotes grandes en varios momentos (ej. 120 jamones por partes).
	productionHistory: protectedProcedure.input(z.void()).query(async () => {
		const rows = await db
			.select({
				productId: inventoryTransactions.product_id,
				productName: products.name,
				kg: inventoryTransactions.quantity_change_kg,
				pieces: inventoryTransactions.quantity_change_pieces,
				date: inventoryTransactions.created_at,
			})
			.from(inventoryTransactions)
			.innerJoin(products, eq(products.id, inventoryTransactions.product_id))
			.where(eq(inventoryTransactions.transaction_type, "PRODUCCION"))
			.orderBy(inventoryTransactions.created_at);

		const map = new Map<
			number,
			{
				productId: number;
				productName: string;
				weighings: { kg: number; pieces: number; date: Date | null }[];
				totalKg: number;
				totalPieces: number;
			}
		>();
		for (const r of rows) {
			if (r.productId == null) continue;
			const kg = Number(r.kg) || 0;
			const pcs = Number(r.pieces) || 0;
			const cur = map.get(r.productId) ?? {
				productId: r.productId,
				productName: r.productName,
				weighings: [],
				totalKg: 0,
				totalPieces: 0,
			};
			cur.weighings.push({ kg, pieces: pcs, date: r.date });
			cur.totalKg += kg;
			cur.totalPieces += pcs;
			map.set(r.productId, cur);
		}
		return [...map.values()].sort((a, b) =>
			a.productName.localeCompare(b.productName),
		);
	}),

	// Cierre del día: por producto, Entró (producido) − Salió (vendido) = Quedó.
	//  - Entró: producción y compras del día (DESPIECE/PRODUCCION/PESAJE/COMPRA, piezas/kg positivos)
	//  - Salió: ventas del día (VENTA, en valor absoluto)
	cierre: lecturaOperativaProcedure
		.input(z.object({ date: z.string() }))
		.output(
			z.object({
				rows: z.array(
					z.object({
						productId: z.number(),
						name: z.string(),
						category: z.string().nullable(),
						entroPz: z.number(),
						entroKg: z.number(),
						salioPz: z.number(),
						salioKg: z.number(),
					}),
				),
			}),
		)
		.query(async ({ input }) => {
			const res = executeRows<{
				pid: number;
				name: string;
				category: string | null;
				entro_pz: number;
				entro_kg: string | number;
				salio_pz: number;
				salio_kg: string | number;
			}>(
				await db.execute(sql`
				SELECT p.id AS pid, p.name, p.category,
					COALESCE(SUM(CASE WHEN it.transaction_type IN ('DESPIECE','PRODUCCION','PESAJE','COMPRA') AND it.quantity_change_pieces > 0 THEN it.quantity_change_pieces ELSE 0 END),0)::int AS entro_pz,
					COALESCE(SUM(CASE WHEN it.transaction_type IN ('DESPIECE','PRODUCCION','PESAJE','COMPRA') AND COALESCE(it.quantity_change_kg,0) > 0 THEN it.quantity_change_kg ELSE 0 END),0) AS entro_kg,
					COALESCE(SUM(CASE WHEN it.transaction_type = 'VENTA' THEN -it.quantity_change_pieces ELSE 0 END),0)::int AS salio_pz,
					COALESCE(SUM(CASE WHEN it.transaction_type = 'VENTA' THEN -COALESCE(it.quantity_change_kg,0) ELSE 0 END),0) AS salio_kg
				FROM inventory_transactions it
				JOIN products p ON p.id = it.product_id
				WHERE it.created_at::date = ${input.date}
				GROUP BY p.id, p.name, p.category
				ORDER BY p.name
			`),
			);

			const rows = res
				.map((r) => ({
					productId: Number(r.pid),
					name: r.name,
					category: r.category,
					entroPz: Number(r.entro_pz) || 0,
					entroKg: Number(r.entro_kg) || 0,
					salioPz: Number(r.salio_pz) || 0,
					salioKg: Number(r.salio_kg) || 0,
				}))
				.filter(
					(r) =>
						r.entroPz > 0 || r.entroKg > 0 || r.salioPz > 0 || r.salioKg > 0,
				);
			return { rows };
		}),

	// Calibra las recetas con los pesos reales pesados en un día: recalcula el
	// yield_weight_ratio de cada transformación cuya pieza fue pesada ese día.
	//  - Para piezas del canal (1er nivel): % = kg de la pieza / kg del canal.
	//  - Para sub-piezas (2º nivel): % = kg de la pieza / kg de su pieza padre
	//    (solo si el padre también se pesó). Lo no pesado se conserva.
	calibrateFromDay: calibrarProcedure
		.input(z.object({ date: z.string() }))
		.mutation(async ({ input }) => {
			// Peso de canal del día (verificado si existe, si no el comprado)
			const buys = await db
				.select({
					total: channelPurchases.total_kg,
					verif: channelPurchases.verified_kg,
				})
				.from(channelPurchases)
				.where(eq(channelPurchases.purchase_date, input.date));
			const totalCanalKg = buys.reduce(
				(a, b) =>
					a + (b.verif != null ? Number(b.verif) : Number(b.total) || 0),
				0,
			);
			if (totalCanalKg <= 0) {
				throw new Error(
					"Captura primero la compra/peso de canales del día (Compra del día).",
				);
			}

			// Kg real pesado por producto ese día (renglones PESADO)
			const realRows = (await db.execute(sql`
				SELECT oi.product_id AS pid, COALESCE(SUM(oi.quantity_kg),0) AS kg
				FROM order_items oi
				JOIN orders o ON o.id = oi.order_id
				WHERE ${sqlRealKgItem}
				  AND oi.product_id IS NOT NULL
				  AND o.created_at::date = ${input.date}
				GROUP BY oi.product_id
			`)) as unknown as { pid: number; kg: string | number }[];
			const realW = new Map<number, number>();
			for (const r of realRows as any[]) {
				realW.set(Number(r.pid), Number(r.kg) || 0);
			}

			const txns = await db
				.select({
					id: productTransformations.id,
					parentId: productTransformations.parent_product_id,
					childId: productTransformations.child_product_id,
					isVariant: productTransformations.is_variant,
				})
				.from(productTransformations)
				.where(eq(productTransformations.is_active, true));

			const childIds = new Set(txns.map((t) => t.childId));
			const isRoot = (id: number) => !childIds.has(id); // canal: no es hijo de nadie

			let updated = 0;
			for (const t of txns) {
				// Las variantes (conversión 1:1 de presentación) no tienen
				// rendimiento de despiece: no se recalibran.
				if (t.isVariant) continue;
				const childKg = realW.get(t.childId);
				if (!childKg || childKg <= 0) continue;
				let newRatio: number;
				if (isRoot(t.parentId)) {
					newRatio = childKg / totalCanalKg;
				} else {
					const parentKg = realW.get(t.parentId);
					if (!parentKg || parentKg <= 0) continue;
					newRatio = childKg / parentKg;
				}
				await db
					.update(productTransformations)
					.set({
						yield_weight_ratio: newRatio.toFixed(4),
						updated_at: new Date(),
					})
					.where(eq(productTransformations.id, t.id));
				updated += 1;
			}
			return { updated, totalCanalKg, piezasPesadas: realW.size };
		}),

	// Lista de canales (raíz del despiece) para elegir qué proyectar
	canales: protectedProcedure.input(z.void()).query(async () => {
		const rows = await db
			.select({
				id: products.id,
				name: products.name,
				avgWeight: products.avg_weight_per_piece_kg,
			})
			.from(products)
			.where(
				and(
					eq(products.is_parent_product, true),
					ilike(products.name, "CANAL%"),
				),
			)
			.orderBy(products.name);
		return rows.map((r) => ({
			id: r.id,
			name: r.name,
			avgWeight: Number(r.avgWeight ?? 60),
		}));
	}),

	// Panel de Despiece: canales disponibles (inventario) + recetas nivel-1 de
	// cada canal + demanda viva por pieza (pedidos abiertos). Todo lo que la UI
	// necesita para "de N canales salen X piernas; me pidieron M; despieza K".
	despiecePanel: protectedProcedure.input(z.void()).query(async () => {
		// 1) Canales (raíz) con su stock disponible
		const canalRows = await db
			.select({
				id: products.id,
				name: products.name,
				stock: products.stock_pieces,
				avg: products.avg_weight_per_piece_kg,
			})
			.from(products)
			.where(
				and(
					eq(products.is_parent_product, true),
					ilike(products.name, "CANAL%"),
				),
			)
			.orderBy(products.name);
		const canalIds = canalRows.map((c) => c.id);

		// 2) Catálogo (nombres, peso promedio y stock de las piezas hijas)
		const prods = await db
			.select({
				id: products.id,
				name: products.name,
				avg: products.avg_weight_per_piece_kg,
				stockPieces: products.stock_pieces,
				stockKg: products.stock_kg,
			})
			.from(products);
		const prodMap = new Map(prods.map((p) => [p.id, p]));

		// 3) Todas las recetas activas de una vez: nivel-1 (padre = canal) y
		// sub-despieces (nivel 2+: la pieza se despieza a su vez)
		const allRecRows = await db
			.select({
				parentId: productTransformations.parent_product_id,
				childId: productTransformations.child_product_id,
				pieces: productTransformations.yield_quantity_pieces,
				ratio: productTransformations.yield_weight_ratio,
				type: productTransformations.transformation_type,
				isVariant: productTransformations.is_variant,
			})
			.from(productTransformations)
			.where(eq(productTransformations.is_active, true));

		const canalIdSet = new Set(canalIds);
		const mapRec = (r: (typeof allRecRows)[number]) => ({
			parentId: r.parentId,
			childId: r.childId,
			childName: prodMap.get(r.childId)?.name ?? `#${r.childId}`,
			pieces: Number(r.pieces) || 0,
			ratio: Number(r.ratio) || 0,
			type: r.type ?? "",
			isVariant: r.isVariant === true,
			childAvgWeight: Number(prodMap.get(r.childId)?.avg ?? 0),
			childStockPieces: prodMap.get(r.childId)?.stockPieces ?? 0,
			childStockKg: Number(prodMap.get(r.childId)?.stockKg ?? 0),
		});
		// Nivel 1 (lo que genera despiezar el canal): sin variantes.
		const recipes = allRecRows
			.filter((r) => canalIdSet.has(r.parentId) && r.isVariant !== true)
			.map(mapRec);
		// Sub-despieces de cualquier pieza no-canal (la UI los busca por parentId)
		const subRecipes = allRecRows
			.filter((r) => !canalIdSet.has(r.parentId))
			.map(mapRec);

		// Tipo (estilo) de cada canal = el transformation_type de sus recetas
		const typeByCanal = new Map<number, string>();
		for (const r of recipes) {
			if (r.type && !typeByCanal.has(r.parentId))
				typeByCanal.set(r.parentId, r.type);
		}

		// 4) Demanda viva por pieza: pedidos no cerrados, renglones por producir
		const demandRows = (await db.execute(sql`
			SELECT oi.product_id AS pid,
			       COALESCE(SUM(oi.quantity_pieces),0)::int AS pieces,
			       COALESCE(SUM(oi.quantity_kg),0) AS kg
			FROM order_items oi
			JOIN orders o ON o.id = oi.order_id
			WHERE oi.product_id IS NOT NULL
			  AND ${sqlOpenOrder}
			  AND ${sqlUnsatisfiedItem}
			GROUP BY oi.product_id
		`)) as unknown as { pid: number; pieces: number; kg: string | number }[];
		const demandByProduct: Record<number, { pieces: number; kg: number }> = {};
		for (const r of demandRows) {
			demandByProduct[Number(r.pid)] = {
				pieces: Number(r.pieces) || 0,
				kg: Number(r.kg) || 0,
			};
		}

		const canales = canalRows.map((c) => ({
			canalProductId: c.id,
			name: c.name,
			type: typeByCanal.get(c.id) ?? "",
			stockPieces: c.stock ?? 0,
			avgWeight: Number(c.avg ?? 0),
		}));

		return { canales, recipes, subRecipes, demandByProduct };
	}),

	// Plan de despiece sugerido por Antonella: a partir de los pedidos abiertos,
	// calcula cuántos canales de cada tipo conviene despiezar para cubrir la
	// demanda (descontando el stock ya despiezado) y qué piezas se generarían.
	suggestDespiecePlan: protectedProcedure
		.input(z.void())
		.output(
			z.object({
				hasDemand: z.boolean(),
				totalCanals: z.number(),
				plan: z.array(
					z.object({
						canalProductId: z.number(),
						canalName: z.string(),
						type: z.string(),
						quantity: z.number(),
						generates: z.array(
							z.object({
								name: z.string(),
								pieces: z.number(),
								kg: z.number(),
							}),
						),
					}),
				),
			}),
		)
		.query(async () => {
			// Canales raíz con stock
			const canalRows = await db
				.select({
					id: products.id,
					name: products.name,
					stock: products.stock_pieces,
					avg: products.avg_weight_per_piece_kg,
				})
				.from(products)
				.where(
					and(
						eq(products.is_parent_product, true),
						ilike(products.name, "CANAL%"),
					),
				)
				.orderBy(products.name);
			const canalIds = canalRows.map((c) => c.id);
			if (canalIds.length === 0)
				return { hasDemand: false, totalCanals: 0, plan: [] };

			const prods = await db
				.select({
					id: products.id,
					name: products.name,
					avg: products.avg_weight_per_piece_kg,
					stockPieces: products.stock_pieces,
				})
				.from(products);
			const prodMap = new Map(prods.map((p) => [p.id, p]));

			const recRows = await db
				.select({
					parentId: productTransformations.parent_product_id,
					childId: productTransformations.child_product_id,
					pieces: productTransformations.yield_quantity_pieces,
					ratio: productTransformations.yield_weight_ratio,
					type: productTransformations.transformation_type,
				})
				.from(productTransformations)
				.where(
					and(
						eq(productTransformations.is_active, true),
						despieceRecipeFilter(),
					),
				);
			const canalIdSet = new Set(canalIds);

			// Demanda viva por pieza
			const demandRows = (await db.execute(sql`
				SELECT oi.product_id AS pid,
				       COALESCE(SUM(oi.quantity_pieces),0)::int AS pieces
				FROM order_items oi
				JOIN orders o ON o.id = oi.order_id
				WHERE oi.product_id IS NOT NULL
				  AND ${sqlOpenOrder}
				  AND ${sqlUnsatisfiedItem}
				GROUP BY oi.product_id
			`)) as unknown as { pid: number; pieces: number }[];
			const demand = new Map<number, number>();
			for (const r of demandRows)
				demand.set(Number(r.pid), Number(r.pieces) || 0);
			const hasDemand = [...demand.values()].some((v) => v > 0);

			const plan: {
				canalProductId: number;
				canalName: string;
				type: string;
				quantity: number;
				generates: { name: string; pieces: number; kg: number }[];
			}[] = [];

			for (const canal of canalRows) {
				const canalRecipes = recRows.filter((r) => r.parentId === canal.id);
				if (canalRecipes.length === 0) continue;
				const type = canalRecipes.find((r) => r.type)?.type ?? "";

				// Canales necesarios = máx sobre las piezas con demanda no cubierta
				let need = 0;
				for (const r of canalRecipes) {
					const pzPerCanal = Number(r.pieces) || 0;
					if (pzPerCanal <= 0) continue;
					const dem = demand.get(r.childId) ?? 0;
					if (dem <= 0) continue;
					const stock = prodMap.get(r.childId)?.stockPieces ?? 0;
					const missing = Math.max(0, dem - stock);
					if (missing <= 0) continue;
					need = Math.max(need, Math.ceil(missing / pzPerCanal));
				}
				const quantity = Math.min(need, canal.stock ?? 0);
				if (quantity <= 0) continue;

				const avgW = Number(canal.avg ?? 0);
				const generates = canalRecipes.map((r) => ({
					name: prodMap.get(r.childId)?.name ?? `#${r.childId}`,
					pieces: quantity * (Number(r.pieces) || 0),
					kg: quantity * avgW * (Number(r.ratio) || 0),
				}));

				plan.push({
					canalProductId: canal.id,
					canalName: canal.name,
					type,
					quantity,
					generates,
				});
			}

			const totalCanals = plan.reduce((s, p) => s + p.quantity, 0);
			return { hasDemand, totalCanals, plan };
		}),

	// Proyecta las piezas resultado del despiece de N canales.
	// Cascada recursiva por yield_weight_ratio: 1er nivel (canal → padres)
	// y 2º nivel (BASE: padre → piezas finales). Devuelve árbol + hojas.
	projectFromCanales: protectedProcedure
		.input(
			z.object({
				canales: z
					.array(
						z.object({
							canalProductId: z.number(),
							numCanales: z.number().min(0),
						}),
					)
					.min(1),
			}),
		)
		.query(async ({ input }) => {
			// Todas las transformaciones activas + catálogo de productos
			const txns = await db
				.select({
					parentId: productTransformations.parent_product_id,
					childId: productTransformations.child_product_id,
					pieces: productTransformations.yield_quantity_pieces,
					ratio: productTransformations.yield_weight_ratio,
				})
				.from(productTransformations)
				.where(
					and(
						eq(productTransformations.is_active, true),
						despieceRecipeFilter(),
					),
				);

			const prods = await db
				.select({
					id: products.id,
					name: products.name,
					avg: products.avg_weight_per_piece_kg,
				})
				.from(products);
			const prodMap = new Map(prods.map((p) => [p.id, p]));

			const byParent = new Map<number, typeof txns>();
			for (const t of txns) {
				const arr = byParent.get(t.parentId) ?? [];
				arr.push(t);
				byParent.set(t.parentId, arr);
			}

			type Node = {
				productId: number;
				productName: string;
				pieces: number;
				kgEstimado: number;
				level: number;
				isLeaf: boolean;
			};
			const acc = new Map<number, Node>();

			const add = (
				id: number,
				name: string,
				pieces: number,
				kg: number,
				level: number,
				isLeaf: boolean,
			) => {
				const cur = acc.get(id);
				if (cur) {
					cur.pieces += pieces;
					cur.kgEstimado += kg;
					cur.isLeaf = cur.isLeaf && isLeaf;
					cur.level = Math.min(cur.level, level);
				} else {
					acc.set(id, {
						productId: id,
						productName: name,
						pieces,
						kgEstimado: kg,
						level,
						isLeaf,
					});
				}
			};

			const recurse = (
				parentId: number,
				parentKg: number,
				parentPieces: number,
				level: number,
				path: Set<number>,
			) => {
				const children = byParent.get(parentId);
				if (!children || children.length === 0) return;
				for (const c of children) {
					if (path.has(c.childId)) continue; // evita ciclos
					const childPieces = parentPieces * Number(c.pieces);
					const childKg = parentKg * Number(c.ratio);
					const grand = byParent.get(c.childId);
					const isLeaf = !grand || grand.length === 0;
					const name = prodMap.get(c.childId)?.name ?? `#${c.childId}`;
					add(c.childId, name, childPieces, childKg, level, isLeaf);
					if (!isLeaf) {
						recurse(
							c.childId,
							childKg,
							childPieces,
							level + 1,
							new Set([...path, c.childId]),
						);
					}
				}
			};

			for (const canal of input.canales) {
				if (canal.numCanales <= 0) continue;
				const canalProd = prodMap.get(canal.canalProductId);
				const canalWeight = Number(canalProd?.avg ?? 60);
				const totalKg = canal.numCanales * canalWeight;
				recurse(
					canal.canalProductId,
					totalKg,
					canal.numCanales,
					1,
					new Set([canal.canalProductId]),
				);
			}

			const round3 = (n: number) => Number(n.toFixed(3));
			const nodes = [...acc.values()]
				.sort(
					(a, b) =>
						a.level - b.level || a.productName.localeCompare(b.productName),
				)
				.map((n) => ({
					...n,
					pieces: Math.round(n.pieces),
					kgEstimado: round3(n.kgEstimado),
				}));
			// Hojas = piezas finales (lo que realmente se pesa/vende)
			const leaves = nodes
				.filter((n) => n.isLeaf)
				.map((n) => ({
					productId: n.productId,
					productName: n.productName,
					pieces: n.pieces,
					kgEstimado: n.kgEstimado,
				}));
			const totalKgEstimado = round3(
				leaves.reduce((a, n) => a + n.kgEstimado, 0),
			);
			return { nodes, leaves, totalKgEstimado };
		}),

	// Comparativa de rendimiento por proveedor (de todas las hojas)
	byProvider: lecturaOperativaProcedure.input(z.void()).query(async () => {
		const sheets = await db.select().from(yieldSheets);

		const agg = new Map<
			string,
			{ kgComprado: number; kgReal: number; canales: number; hojas: number }
		>();
		for (const s of sheets) {
			const prov =
				((s as any).supplier as string | null)?.trim() || "Sin proveedor";
			const items = await db
				.select({ kg: yieldSheetItems.kg_total })
				.from(yieldSheetItems)
				.where(eq(yieldSheetItems.sheet_id, s.id));
			const kgReal = items.reduce((a, i) => a + Number(i.kg), 0);
			const cur = agg.get(prov) ?? {
				kgComprado: 0,
				kgReal: 0,
				canales: 0,
				hojas: 0,
			};
			cur.kgComprado += Number(s.kg_comprado);
			cur.kgReal += kgReal;
			cur.canales += s.num_canales;
			cur.hojas += 1;
			agg.set(prov, cur);
		}

		return [...agg.entries()].map(([supplier, v]) => ({
			supplier,
			...v,
			rendimiento: v.kgComprado > 0 ? (v.kgReal / v.kgComprado) * 100 : 0,
		}));
	}),

	// Detalle de una hoja con sus renglones (datos compartidos del negocio)
	get: lecturaOperativaProcedure
		.input(z.object({ id: z.number() }))
		.query(async ({ input }) => {
			const [sheet] = await db
				.select()
				.from(yieldSheets)
				.where(eq(yieldSheets.id, input.id))
				.limit(1);
			if (!sheet) return null;
			const items = await db
				.select()
				.from(yieldSheetItems)
				.where(eq(yieldSheetItems.sheet_id, input.id))
				.orderBy(yieldSheetItems.sort_order);
			return { sheet, items };
		}),

	// Crear hoja nueva con sus renglones
	create: hojasProcedure.input(sheetInput).mutation(async ({ ctx, input }) => {
		return db.transaction(async (tx) => {
			const [sheet] = await tx
				.insert(yieldSheets)
				.values({
					sheet_date: input.sheetDate ?? undefined,
					num_canales: input.numCanales,
					kg_comprado: input.kgComprado.toFixed(3),
					supplier: input.supplier,
					notes: input.notes,
					user_uid: ctx.user.id,
				})
				.returning();

			if (input.items.length > 0) {
				await tx.insert(yieldSheetItems).values(
					input.items.map((it, idx) => ({
						sheet_id: sheet.id,
						product_id: it.productId ?? null,
						product_name: it.productName,
						pieces: it.pieces,
						kg_total: it.kgTotal.toFixed(3),
						weighed: it.weighed,
						sort_order: it.sortOrder ?? idx,
					})),
				);
			}
			return { id: sheet.id };
		});
	}),

	// Actualizar hoja: reemplaza cabecera + renglones
	update: hojasProcedure
		.input(sheetInput.extend({ id: z.number() }))
		.mutation(async ({ input }) => {
			return db.transaction(async (tx) => {
				await tx
					.update(yieldSheets)
					.set({
						sheet_date: input.sheetDate ?? undefined,
						num_canales: input.numCanales,
						kg_comprado: input.kgComprado.toFixed(3),
						supplier: input.supplier,
						notes: input.notes,
						updated_at: new Date(),
					})
					.where(eq(yieldSheets.id, input.id));

				await tx
					.delete(yieldSheetItems)
					.where(eq(yieldSheetItems.sheet_id, input.id));

				if (input.items.length > 0) {
					await tx.insert(yieldSheetItems).values(
						input.items.map((it, idx) => ({
							sheet_id: input.id,
							product_id: it.productId ?? null,
							product_name: it.productName,
							pieces: it.pieces,
							kg_total: it.kgTotal.toFixed(3),
							weighed: it.weighed,
							sort_order: it.sortOrder ?? idx,
						})),
					);
				}
				return { id: input.id };
			});
		}),

	delete: hojasProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ input }) => {
			await db.delete(yieldSheets).where(eq(yieldSheets.id, input.id));
			return { success: true };
		}),
});
