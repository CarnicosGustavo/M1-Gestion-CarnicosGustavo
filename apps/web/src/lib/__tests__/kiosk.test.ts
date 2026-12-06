import { describe, expect, test } from "bun:test";
import {
	isKioskHost,
	isKioskPathAllowed,
	kioskHosts,
	requestHost,
} from "../kiosk";

const headers = (entries: Record<string, string>) => ({
	get: (name: string) => entries[name] ?? null,
});

describe("kiosco app.carnicosgustavo.com", () => {
	test("por defecto solo app.carnicosgustavo.com es kiosco", () => {
		expect(kioskHosts(undefined)).toEqual(["app.carnicosgustavo.com"]);
		expect(isKioskHost("app.carnicosgustavo.com")).toBe(true);
		expect(isKioskHost("dashboard.carnicosgustavo.com")).toBe(false);
	});

	test("KIOSK_HOSTS admite varios dominios", () => {
		const hosts = kioskHosts(" App.Ejemplo.com , otro.test ");
		expect(isKioskHost("app.ejemplo.com", hosts)).toBe(true);
		expect(isKioskHost("otro.test", hosts)).toBe(true);
	});

	test("toma el host reenviado por el proxy y quita el puerto", () => {
		expect(
			requestHost(
				headers({
					"x-forwarded-host": "app.carnicosgustavo.com",
					host: "x:3000",
				}),
				"0.0.0.0:3000",
			),
		).toBe("app.carnicosgustavo.com");
		expect(
			requestHost(headers({ host: "APP.carnicosgustavo.com:443" }), ""),
		).toBe("app.carnicosgustavo.com");
	});

	test("solo deja pasar la v2, el login y las APIs", () => {
		for (const path of [
			"/admin/weighing-station/v2",
			"/login",
			"/login/olvide",
			"/api/trpc/orders.list",
			"/api/auth/sign-in/email",
		]) {
			expect(isKioskPathAllowed(path)).toBe(true);
		}
		for (const path of [
			"/",
			"/admin",
			"/admin/weighing-station",
			"/admin/orders",
			"/admin/weighing-station/v2x",
			"/dev/pesaje-preview",
		]) {
			expect(isKioskPathAllowed(path)).toBe(false);
		}
	});
});
