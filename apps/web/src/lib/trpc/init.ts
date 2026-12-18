import {
	adminProcedure,
	almacenProcedure,
	cajeroProcedure,
	createCallerFactory,
	protectedProcedure,
	publicProcedure,
	router,
	type TRPCContext,
	type UserRole,
	withRole,
} from "@finopenpos/api";
import { rolesCon } from "@finopenpos/api/permissions";
import { getAuthUser } from "@/lib/auth-guard";

export {
	router,
	createCallerFactory,
	publicProcedure,
	protectedProcedure,
	adminProcedure,
	almacenProcedure,
	cajeroProcedure,
	withRole,
};
export type { TRPCContext, UserRole };

// Procedimientos de compras y CEDIS (P30-4). Los roles salen de
// `@finopenpos/api/permissions`, la misma fuente que usa la UI.
export const comprasProcedure = withRole(...rolesCon("guardarCompras"));
export const cedisProcedure = withRole(...rolesCon("cedis"));
export const compraProveedorProcedure = withRole(
	...rolesCon("compraProveedor"),
);
export const registrarCanalProcedure = withRole(...rolesCon("registrarCanal"));
export const calibrarProcedure = withRole(...rolesCon("calibrarRendimiento"));
export const hojasProcedure = withRole(...rolesCon("hojasDespiece"));
// Lecturas compartidas de compras/CEDIS/rendimiento (PR #42, CCB I-3).
export const lecturaOperativaProcedure = withRole(...rolesCon("leerOperativo"));

export const createTRPCContext = async (): Promise<TRPCContext> => {
	const user = await getAuthUser();
	return {
		// El rol llega tal cual de la BD (null si falta). protectedProcedure
		// rechaza cualquier rol que no sea admin, almacen o cajero.
		user: user ? { ...user, role: user.role ?? null } : null,
	};
};
