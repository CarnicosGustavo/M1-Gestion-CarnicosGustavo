/** Ruta de la estación de pesaje de una pantalla. */
export const PESAJE_V2 = "/admin/weighing-station/v2";

/**
 * Dominios «solo báscula»: abren únicamente la estación v2 a pantalla completa,
 * sin acceso al resto del dashboard. Configurable con KIOSK_HOSTS (separados
 * por coma); por defecto app.carnicosgustavo.com.
 */
export function kioskHosts(env: string | undefined = process.env.KIOSK_HOSTS) {
	return (env ?? "app.carnicosgustavo.com")
		.split(",")
		.map((host) => host.trim().toLowerCase())
		.filter(Boolean);
}

export function isKioskHost(host: string, hosts = kioskHosts()): boolean {
	return hosts.includes(host);
}

/** Host real de la petición (detrás del proxy de Coolify), sin puerto. */
export function requestHost(
	headers: { get(name: string): string | null },
	fallback: string,
): string {
	const raw =
		headers.get("x-forwarded-host") ?? headers.get("host") ?? fallback;
	return raw.split(",")[0].trim().split(":")[0].toLowerCase();
}

/** En modo kiosco solo se permiten la v2, el login y las APIs que usa. */
export function isKioskPathAllowed(pathname: string): boolean {
	return (
		pathname === PESAJE_V2 ||
		pathname.startsWith(`${PESAJE_V2}/`) ||
		pathname.startsWith("/login") ||
		pathname.startsWith("/auth") ||
		pathname.startsWith("/api/") ||
		pathname.startsWith("/_next/")
	);
}
