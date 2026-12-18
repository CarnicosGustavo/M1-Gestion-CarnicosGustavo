"use client";

import { type Permiso, puede } from "@finopenpos/api/permissions";
import { createContext, useContext } from "react";

/**
 * Rol del usuario en sesión para la UI del admin. Lo pone `admin/layout.tsx`
 * (que ya lo lee del servidor). Sirve solo para ocultar o deshabilitar lo que
 * el rol no puede usar: el servidor valida siempre.
 */
const RolContext = createContext<string | null>(null);

export function RolProvider({
	rol,
	children,
}: {
	rol: string | null;
	children: React.ReactNode;
}) {
	return <RolContext.Provider value={rol}>{children}</RolContext.Provider>;
}

/** ¿El rol de la sesión puede ejecutar este permiso? (misma regla que el servidor) */
export function usePuede(permiso: Permiso): boolean {
	return puede(useContext(RolContext), permiso);
}

/** Aviso corto para pantallas o botones que el rol no puede usar. */
export function AvisoSinPermiso({ texto }: { texto: string }) {
	return (
		<p
			role="note"
			className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900 text-sm dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
		>
			{texto}
		</p>
	);
}
