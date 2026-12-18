import { esRolValido } from "@finopenpos/api/permissions";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";

type DrizzleDb = Parameters<typeof drizzleAdapter>[0];

interface AuthOptions {
	db: DrizzleDb;
	baseURL?: string;
	trustedOrigins?: string[];
	/** Envía el enlace de «Olvidé mi contraseña». Sin él, la función queda apagada. */
	sendResetPassword?: (data: {
		user: { email: string; name: string };
		url: string;
	}) => Promise<void>;
}

/**
 * El registro público está deshabilitado: el endpoint HTTP /sign-up/email
 * responde 403. Los usuarios los crea un administrador desde /signup
 * (llamada del lado del servidor). Para reactivar el registro público
 * (solo desarrollo local) define ALLOW_PUBLIC_SIGNUP=true.
 */
const allowPublicSignup = process.env.ALLOW_PUBLIC_SIGNUP === "true";

export function createAuth({
	db,
	baseURL,
	trustedOrigins,
	sendResetPassword,
}: AuthOptions) {
	return betterAuth({
		baseURL,
		database: drizzleAdapter(db, { provider: "pg" }),
		// autoSignIn=false: crear un usuario no abre sesión como ese usuario
		// (el admin que lo crea conserva su propia sesión).
		emailAndPassword: {
			enabled: true,
			autoSignIn: false,
			// El enlace dura 1 hora y cierra las demás sesiones al cambiarla.
			resetPasswordTokenExpiresIn: 3600,
			revokeSessionsOnPasswordReset: true,
			...(sendResetPassword
				? {
						sendResetPassword: ({ user, url }) =>
							sendResetPassword({ user, url }),
					}
				: {}),
		},
		trustedOrigins,
		hooks: {
			before: createAuthMiddleware(async (ctx) => {
				// ctx.request solo existe cuando la llamada llega por HTTP;
				// las llamadas internas (auth.api.signUpEmail en el servidor) no lo traen.
				if (
					ctx.path === "/sign-up/email" &&
					ctx.request &&
					!allowPublicSignup
				) {
					throw new APIError("FORBIDDEN", {
						message: "Public sign-up is disabled",
					});
				}
			}),
		},
		// Roles estrictos (I-1): la columna user.role es obligatoria y solo
		// admite admin, almacen o cajero. Se declara como campo adicional para
		// que el alta la escriba en el mismo INSERT (ya no hay DEFAULT 'user').
		user: {
			additionalFields: {
				role: {
					type: "string",
					required: false,
					input: true,
				},
			},
		},
		databaseHooks: {
			user: {
				create: {
					// Ninguna cuenta nueva puede nacer sin rol válido.
					before: async (u) => {
						if (!esRolValido((u as { role?: unknown }).role)) {
							throw new APIError("BAD_REQUEST", {
								message:
									"El rol es obligatorio y debe ser admin, almacen o cajero",
							});
						}
					},
				},
				update: {
					// Tampoco se puede dejar a un usuario sin rol válido al editarlo.
					before: async (u) => {
						const role = (u as { role?: unknown }).role;
						if (role !== undefined && !esRolValido(role)) {
							throw new APIError("BAD_REQUEST", {
								message:
									"El rol es obligatorio y debe ser admin, almacen o cajero",
							});
						}
					},
				},
			},
		},
		plugins: [nextCookies()],
	});
}

export type Auth = ReturnType<typeof createAuth>;
