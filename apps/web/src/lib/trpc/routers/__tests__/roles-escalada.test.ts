import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { conRolDeAlta, createAuth } from "@finopenpos/auth";
import { createTestDb, SCHEMA_DDL } from "./helpers";

// M-1: pruebas REALES contra el handler de Better Auth con PGlite.
process.env.BETTER_AUTH_SECRET ??= "secreto-de-prueba-".padEnd(48, "x");

const BASE = "http://localhost:3000";
const { pg, db } = createTestDb();
const auth = createAuth({ db: db as any, baseURL: BASE });

async function rolEnBd(email: string): Promise<string | null | undefined> {
	const r = await pg.query<{ role: string | null }>(
		'select role from "user" where email = $1',
		[email],
	);
	return r.rows[0]?.role;
}

async function post(path: string, body: unknown, cookie?: string) {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		origin: BASE,
	};
	if (cookie) headers.cookie = cookie;
	return auth.handler(
		new Request(`${BASE}/api/auth${path}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		}),
	);
}

async function sesion(email: string, password: string): Promise<string> {
	const res = await post("/sign-in/email", { email, password });
	if (res.status !== 200) {
		throw new Error(`login ${email}: ${res.status} ${await res.text()}`);
	}
	return res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

const PASS = "contrasena-segura-123";

beforeAll(async () => {
	await pg.exec(SCHEMA_DDL);
});
afterAll(async () => {
	await pg.close();
});

describe("M-1: alta desde el servidor con rol válido (real)", () => {
	for (const role of ["admin", "cajero", "almacen"] as const) {
		it(`conRolDeAlta("${role}") crea la cuenta con ese rol en la BD`, async () => {
			const email = `alta-${role}@test.local`;
			const res = await conRolDeAlta(role, () =>
				auth.api.signUpEmail({
					body: { email, password: PASS, name: `Alta ${role}` },
				}),
			);
			expect(res.user.id).toBeTruthy();
			expect(await rolEnBd(email)).toBe(role);
		});
	}

	it("alta del servidor sin conRolDeAlta se rechaza (no nace sin rol)", async () => {
		const email = "sin-rol@test.local";
		await expect(
			auth.api.signUpEmail({
				body: { email, password: PASS, name: "Sin rol" },
			}),
		).rejects.toThrow();
		expect(await rolEnBd(email)).toBeUndefined();
	});

	for (const malo of ["user", "", "Admin", "gerente"]) {
		it(`conRolDeAlta("${malo}") se rechaza (fail-closed)`, async () => {
			const email = `malo-${encodeURIComponent(malo) || "vacio"}@test.local`;
			await expect(
				conRolDeAlta(malo, () =>
					auth.api.signUpEmail({
						body: { email, password: PASS, name: "Malo" },
					}),
				),
			).rejects.toThrow();
			expect(await rolEnBd(email)).toBeUndefined();
		});
	}

	it("mandar role en el body del alta se rechaza (input: false)", async () => {
		const email = "body-ignorado@test.local";
		await expect(
			conRolDeAlta("cajero", () =>
				auth.api.signUpEmail({
					body: { email, password: PASS, name: "Body", role: "admin" } as any,
				}),
			),
		).rejects.toThrow();
		expect(await rolEnBd(email)).toBeUndefined();
	});
});

describe("B-1/M-1: un cajero no puede escalar privilegios por /update-user", () => {
	let cookie = "";

	beforeAll(async () => {
		await conRolDeAlta("cajero", () =>
			auth.api.signUpEmail({
				body: { email: "cajero@test.local", password: PASS, name: "Cajero" },
			}),
		);
		cookie = await sesion("cajero@test.local", PASS);
		expect(cookie).toContain("session_token");
	});

	it("la sesión real del cajero funciona (get-session)", async () => {
		const res = await auth.handler(
			new Request(`${BASE}/api/auth/get-session`, {
				headers: { cookie, origin: BASE },
			}),
		);
		expect(res.status).toBe(200);
		const json = (await res.json()) as any;
		expect(json?.user?.email).toBe("cajero@test.local");
	});

	for (const intento of [
		{ role: "admin" },
		{ role: "almacen" },
		{ role: "admin", name: "Cajero Admin" },
		{ role: null },
		{ role: "user" },
		{ role: "" },
	]) {
		it(`POST /update-user ${JSON.stringify(intento)} no cambia el rol en la BD`, async () => {
			const res = await post("/update-user", intento, cookie);
			expect(res.status).not.toBe(500);
			expect(await rolEnBd("cajero@test.local")).toBe("cajero");
		});
	}

	it("con role en el body, /update-user rechaza todo (400) y nada cambia", async () => {
		const res = await post(
			"/update-user",
			{ name: "Cajero Admin", role: "admin" },
			cookie,
		);
		expect(res.status).toBe(400);
		expect(((await res.json()) as any)?.code).toBe("FIELD_NOT_ALLOWED");
	});

	it("cambiar el nombre sí funciona, y el rol sigue siendo cajero", async () => {
		const res = await post("/update-user", { name: "Cajero Nuevo" }, cookie);
		expect(res.status).toBe(200);
		const r = await pg.query<{ name: string; role: string }>(
			'select name, role from "user" where email = $1',
			["cajero@test.local"],
		);
		expect(r.rows[0]?.name).toBe("Cajero Nuevo");
		expect(r.rows[0]?.role).toBe("cajero");
	});

	it("registro público por HTTP sigue deshabilitado aunque mande role admin", async () => {
		const res = await post("/sign-up/email", {
			email: "publico@test.local",
			password: PASS,
			name: "Publico",
			role: "admin",
		});
		expect(res.status).toBe(403);
		expect(await rolEnBd("publico@test.local")).toBeUndefined();
	});
});

describe("I-1: la migración 0006 es idempotente (PGlite real)", () => {
	const sql = readFileSync(
		join(import.meta.dir, "../../../../../drizzle/0006_roles_estrictos.sql"),
		"utf8",
	);
	const stmts = sql.split("--> statement-breakpoint");
	async function correr(p: PGlite) {
		for (const s of stmts) if (s.trim()) await p.exec(s);
	}

	it("dos corridas seguidas sobre una base como producción", async () => {
		const p = new PGlite();
		await p.exec(
			`CREATE TABLE "user" (id text primary key, role text DEFAULT 'user');
			 INSERT INTO "user" VALUES ('a','admin'),('b','admin'),('c','user');`,
		);
		await correr(p);
		await correr(p);
		await correr(p);
		const rows = (
			await p.query<{ role: string }>('select role from "user" order by id')
		).rows;
		expect(rows.map((r) => r.role)).toEqual(["admin", "admin", "admin"]);
		const checks = await p.query(
			`select 1 from pg_constraint where conname = 'user_role_valido' and conrelid = '"user"'::regclass`,
		);
		expect(checks.rows.length).toBe(1);
		await p.close();
	});

	it("sobre una base creada con supabase/schema/app_tables.sql", async () => {
		const p = new PGlite();
		const appTables = readFileSync(
			join(
				import.meta.dir,
				"../../../../../../../supabase/schema/app_tables.sql",
			),
			"utf8",
		);
		await p.exec(appTables);
		await correr(p);
		await correr(p);
		const checks = await p.query(
			`select 1 from pg_constraint where conname = 'user_role_valido' and conrelid = '"user"'::regclass`,
		);
		expect(checks.rows.length).toBe(1);
		await p.close();
	});
});
