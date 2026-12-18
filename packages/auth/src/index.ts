import { AsyncLocalStorage } from "node:async_hooks";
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

/**
 * Rol elegido por el servidor para el alta que está en curso (B-1).
 * `role` no se acepta desde el cliente (`input: false`), así que el alta
 * desde el servidor (admin en /signup, seed) deja aquí el rol y el hook
 * `user.create.before` lo escribe en el INSERT. Solo el código del servidor
 * puede llamar a `conRolDeAlta`; una petición HTTP no puede fijarlo.
 */
const rolDeAlta = new AsyncLocalStorage<string>();

/** Ejecuta `fn` (un alta del lado del servidor) con el rol indicado. */
export function conRolDeAlta<T>(
	role: string,
	fn: () => Promise<T>,
): Promise<T> {
	return rolDeAlta.run(role, fn);
}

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
		// que quede en el INSERT, pero con input: false: el cliente no puede
		// escribirlo (ni en el alta ni en /update-user). B-1.
		user: {
			additionalFields: {
				role: {
					type: "string",
					required: false,
					input: false,
				},
			},
		},
		databaseHooks: {
			user: {
				create: {
					// Ninguna cuenta nueva puede nacer sin rol válido. El rol lo pone
					// el servidor con conRolDeAlta; lo que venga en los datos se ignora.
					before: async (u) => {
						const role = rolDeAlta.getStore();
						if (!esRolValido(role)) {
							throw new APIError("BAD_REQUEST", {
								message:
									"El rol es obligatorio y debe ser admin, almacen o cajero",
							});
						}
						return { data: { ...u, role } };
					},
				},
				update: {
					// El rol solo lo cambia el servidor. Cualquier cambio de rol que
					// llegue por HTTP (/update-user u otra ruta) se rechaza (B-1),
					// aunque input: false ya impide que el cliente lo escriba.
					before: async (u, context) => {
						const role = (u as { role?: unknown }).role;
						if (role === undefined) return;
						const desdeHttp = Boolean(
							(context as { request?: unknown; headers?: unknown } | null)
								?.request || (context as { headers?: unknown } | null)?.headers,
						);
						if (desdeHttp) {
							throw new APIError("FORBIDDEN", {
								message: "El rol no se puede cambiar desde el cliente",
							});
						}
						if (!esRolValido(role)) {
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
