"use server";

import { esRolValido } from "@finopenpos/api/permissions";
import { conRolDeAlta } from "@finopenpos/auth";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { getAuthUser } from "@/lib/auth-guard";

/**
 * Alta de usuarios: solo un administrador con sesión activa puede crear cuentas.
 * El registro público está deshabilitado (ver packages/auth).
 */
export async function signup(formData: FormData) {
	const current = await getAuthUser();
	if (!current) redirect("/login");
	if (current.role !== "admin") redirect("/signup?error=forbidden");

	const name = String(formData.get("name") ?? "").trim();
	const email = String(formData.get("email") ?? "").trim();
	const password = String(formData.get("password") ?? "");
	// Roles estrictos (I-1): hay que elegir admin, almacen o cajero. Si falta
	// o no es válido se rechaza el alta (antes se asumía "cajero").
	const roleInput = formData.get("role");
	if (!esRolValido(roleInput)) redirect("/signup?error=invalid-role");
	const role = roleInput;

	let createdId: string | null = null;
	try {
		// Llamada del lado del servidor, sin headers de la petición: no cambia
		// la sesión del administrador (autoSignIn está deshabilitado).
		// El rol va en el mismo INSERT: la columna ya no tiene DEFAULT 'user'.
		// El rol no se acepta desde el cliente (input: false, B-1): lo fija el
		// servidor con conRolDeAlta y el hook de alta lo escribe en el INSERT.
		const res = await conRolDeAlta(role, () =>
			auth.api.signUpEmail({
				body: { email, password, name },
			}),
		);
		createdId = res.user.id;
	} catch (err) {
		console.error("SignUp failed:", err);
	}
	if (!createdId) redirect("/signup?error=signup-failed");

	redirect("/signup?created=1");
}
