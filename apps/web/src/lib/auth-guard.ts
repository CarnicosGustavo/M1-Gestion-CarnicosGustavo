import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { auth } from "./auth";
import { db } from "./db";
import { user } from "./db/schema";

/**
 * Usuario de la sesión con su rol tal como está en la BD.
 *
 * Roles estrictos (I-1): el rol NO se rellena. Si la fila no existe o
 * `role` es NULL, se devuelve `role: null`; nunca se toma el rol de la
 * sesión ni se asume "cajero". Quien autoriza (tRPC, layouts, acciones)
 * debe tratar null o cualquier valor fuera de admin/almacen/cajero como
 * sin permisos.
 */
export async function getAuthUser() {
	const session = await auth.api.getSession({
		headers: await headers(),
	});

	const sessionUser = session?.user ?? null;
	if (!sessionUser) return null;

	const [dbUser] = await db
		.select({ role: user.role })
		.from(user)
		.where(eq(user.id, sessionUser.id))
		.limit(1);

	return {
		...sessionUser,
		role: dbUser?.role ?? null,
	};
}
