import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTestDb, makeUser, SCHEMA_DDL } from "./helpers";

const { pg, db } = createTestDb();
const appDb = Object.create(db);
appDb.execute = async (q: any) => (await db.execute(q)).rows;
mock.module("@/lib/db", () => ({ db: appDb, pglite: pg }));

const { yieldsRouter } = await import("../yields");
const { createCallerFactory, protectedProcedure, router } = await import(
	"../../init"
);
const { user } = await import("@/lib/db/schema");

const src = (rel: string) =>
	readFileSync(join(import.meta.dir, "../../../..", rel), "utf8");

const INVALIDOS: [string, unknown][] = [
	["null", null],
	["undefined", undefined],
	["vacío", ""],
	["'user'", "user"],
	["desconocido", "invitado"],
	["mayúsculas", "Admin"],
];

// Router mínimo con un procedimiento solo protegido (sin rol específico).
const soloProtegido = router({
	yo: protectedProcedure.query(({ ctx }) => ctx.role),
});

const codigo = async (fn: () => Promise<unknown>) => {
	try {
		await fn();
		return null;
	} catch (e) {
		return (e as any)?.code ?? "ERROR";
	}
};

beforeAll(async () => {
	await pg.exec(SCHEMA_DDL);
});
afterAll(async () => {
	await pg.close();
});

describe("roles estrictos (I-1): fail-closed en tRPC", () => {
	for (const rol of ["admin", "almacen", "cajero"] as const) {
		it(`rol ${rol}: pasa un procedimiento protegido`, async () => {
			const c = createCallerFactory(soloProtegido)({
				user: makeUser(`u-${rol}`, rol),
			});
			expect(await c.yo()).toBe(rol);
		});
	}

	for (const [nombre, rol] of INVALIDOS) {
		it(`rol ${nombre}: FORBIDDEN incluso en un procedimiento solo protegido`, async () => {
			const c = createCallerFactory(soloProtegido)({
				user: makeUser("u-x", rol as any),
			});
			expect(await codigo(() => c.yo())).toBe("FORBIDDEN");
		});

		it(`rol ${nombre}: FORBIDDEN en lecturas de yields (list)`, async () => {
			const c = createCallerFactory(yieldsRouter)({
				user: makeUser("u-x", rol as any),
			});
			expect(await codigo(() => c.list())).toBe("FORBIDDEN");
		});
	}

	it("sin sesión sigue siendo UNAUTHORIZED", async () => {
		const c = createCallerFactory(soloProtegido)({ user: null });
		expect(await codigo(() => c.yo())).toBe("UNAUTHORIZED");
	});
});

describe("roles estrictos (I-1): base de datos", () => {
	const insertar = (id: string, role: string | null) =>
		pg.query(
			`INSERT INTO "user" (id, name, email, role) VALUES ($1, 'N', $2, $3)`,
			[id, `${id}@test.com`, role],
		);

	it("acepta admin, almacen y cajero", async () => {
		for (const r of ["admin", "almacen", "cajero"]) {
			await insertar(`ok-${r}`, r);
		}
		const filas = await db.select().from(user);
		expect(filas.length).toBe(3);
	});

	it("rechaza 'user', vacío y roles desconocidos (CHECK)", async () => {
		for (const r of ["user", "", "invitado"]) {
			let fallo = false;
			try {
				await insertar(`mal-${r || "vacio"}`, r);
			} catch {
				fallo = true;
			}
			expect(fallo).toBe(true);
		}
	});

	it("rechaza NULL y ya no hay DEFAULT 'user' (NOT NULL)", async () => {
		let fallo = false;
		try {
			await insertar("mal-null", null);
		} catch {
			fallo = true;
		}
		expect(fallo).toBe(true);
		let sinRol = false;
		try {
			await pg.query(
				`INSERT INTO "user" (id, name, email) VALUES ('sin-rol', 'N', 'sinrol@test.com')`,
			);
		} catch {
			sinRol = true;
		}
		expect(sinRol).toBe(true);
	});
});

describe("roles estrictos (I-1): sin fallback a cajero en el código", () => {
	it("auth-guard no rellena el rol", () => {
		const guard = src("lib/auth-guard.ts");
		expect(guard).toContain("role: dbUser?.role ?? null");
		expect(guard).not.toContain('?? "cajero"');
		expect(guard).not.toContain("sessionUser as any");
	});

	it("el contexto tRPC no rellena el rol", () => {
		const init = src("lib/trpc/init.ts");
		expect(init).not.toContain('?? "cajero"');
	});

	it("packages/api no convierte un rol ausente en cajero", () => {
		const api = readFileSync(
			join(import.meta.dir, "../../../../../../../packages/api/src/index.ts"),
			"utf8",
		);
		expect(api).not.toContain('|| "cajero"');
		expect(api).toContain("esRolValido(ctx.user.role)");
	});

	it("el alta exige un rol válido y no asume cajero", () => {
		const acciones = src("app/signup/actions.ts");
		expect(acciones).toContain("esRolValido(roleInput)");
		expect(acciones).toContain('redirect("/signup?error=invalid-role")');
		expect(acciones).not.toContain('?? "cajero"');
		expect(acciones).toContain("conRolDeAlta(role");
		expect(acciones).not.toContain("role },");
		const form = src("app/signup/signup-form.tsx");
		expect(form).toContain('defaultValue=""');
		expect(form).toContain("required");
		expect(form).not.toContain('value="user"');
	});

	it("Better Auth exige rol válido al crear usuarios", () => {
		const auth = readFileSync(
			join(import.meta.dir, "../../../../../../../packages/auth/src/index.ts"),
			"utf8",
		);
		expect(auth).toContain("databaseHooks");
		expect(auth).toContain("esRolValido");
	});
});
