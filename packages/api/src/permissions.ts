/**
 * Fuente única de permisos por rol (P30-4, relajado el 14 dic 2026).
 *
 * La usan los dos lados:
 *  - el servidor (routers tRPC) para armar los procedimientos con `withRole`;
 *  - la UI (`usePuede`) para ocultar o deshabilitar lo que el rol no puede
 *    usar, de modo que nadie vea un FORBIDDEN.
 *
 * La UI solo mejora la experiencia: el servidor sigue validando siempre.
 * Solo importa el tipo UserRole (se borra al compilar), así que no arrastra
 * tRPC al bundle del cliente.
 *
 * Roles estrictos (I-1, decisión de Beto): no existe el «usuario sin rol».
 * Todo usuario tiene exactamente uno de ROLES_VALIDOS (admin, almacen,
 * cajero). Un rol ausente (null, undefined, '') o fuera de esa lista
 * (incluido 'user') no obtiene ningún permiso: se deniega en cerrado.
 */

import type { UserRole } from "./index";

/** Los únicos roles que existen. */
export const ROLES_VALIDOS = [
	"admin",
	"almacen",
	"cajero",
] as const satisfies readonly UserRole[];

/** ¿El valor es uno de los roles válidos? Sin recortes ni cambios de mayúsculas. */
export function esRolValido(role: unknown): role is UserRole {
	return (
		typeof role === "string" &&
		(ROLES_VALIDOS as readonly string[]).includes(role)
	);
}

export const PERMISOS = {
	/** yields.savePurchases — "Guardar compra del día" (/admin/purchase). */
	guardarCompras: ["admin", "almacen", "cajero"],
	/** yields.saveCedis y yields.addCedisSupplier (/admin/cedis). */
	cedis: ["admin", "almacen", "cajero"],
	/** yields.recordSupplierPurchase — compra a proveedor (suma inventario). */
	compraProveedor: ["admin", "almacen", "cajero"],
	/**
	 * products.registerChannelPurchase — ingreso de compra de canales desde
	 * Despiece (/admin/disassembly). Solo admin y almacén: es una pantalla de
	 * despiece; el cajero captura la compra del día en /admin/purchase
	 * (guardarCompras). Revisión CCB I-4 en el PR #40.
	 */
	registrarCanal: ["admin", "almacen"],
	/** yields.calibrateFromDay — recalibra recetas con el día (/admin/yield). */
	calibrarRendimiento: ["admin"],
	/** yields.create / update / delete — hojas de despiece (/admin/yield). */
	hojasDespiece: ["admin"],
	/**
	 * Lecturas compartidas de yields.ts (PR #42, revisión CCB I-3): list,
	 * purchaseDates, purchasesByDate, purchaseDay, cedisDay, supplierProducts,
	 * supplierPurchaseHistory, latestPurchase, cierre, byProvider y get.
	 * Desde que los datos son compartidos entre cuentas, una sesión con rol
	 * "user" u otro rol no operativo ya no debe verlos.
	 */
	leerOperativo: ["admin", "almacen", "cajero"],
} as const satisfies Record<string, readonly UserRole[]>;

export type Permiso = keyof typeof PERMISOS;

/** Roles que tienen un permiso (para `withRole`). */
export function rolesCon(permiso: Permiso): readonly UserRole[] {
	return PERMISOS[permiso];
}

/**
 * Devuelve el rol si es válido; si falta o no es válido devuelve null
 * (antes, vacío o ausente contaba como "cajero").
 */
export function normalizarRol(
	role: string | null | undefined,
): UserRole | null {
	return esRolValido(role) ? role : null;
}

/** ¿Este rol puede ejecutar la acción? Misma regla que el servidor. */
export function puede(
	role: string | null | undefined,
	permiso: Permiso,
): boolean {
	const rol = normalizarRol(role);
	return rol !== null && (rolesCon(permiso) as readonly string[]).includes(rol);
}
