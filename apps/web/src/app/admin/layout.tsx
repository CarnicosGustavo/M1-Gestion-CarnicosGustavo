import { esRolValido } from "@finopenpos/api/permissions";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AdminLayout } from "@/components/admin-layout";
import { RolProvider } from "@/components/rol-provider";
import { getAuthUser } from "@/lib/auth-guard";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function Layout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	const user = await getAuthUser();
	if (!user) redirect("/login");
	// Roles estrictos (I-1): una cuenta con rol ausente o no válido no entra
	// al panel. El servidor (tRPC) también la rechaza.
	if (!esRolValido(user.role)) {
		return (
			<main className="flex min-h-screen items-center justify-center bg-muted/40 p-6">
				<div className="max-w-md space-y-3 rounded-lg border bg-card p-6 text-center">
					<h1 className="font-bold text-xl">Acceso denegado</h1>
					<p className="text-muted-foreground text-sm">
						Tu cuenta no tiene un rol válido (administrador, almacén o cajero).
						Pide a un administrador que lo asigne.
					</p>
					<Link
						href="/login"
						className="inline-block text-primary text-sm underline-offset-4 hover:underline"
					>
						Ir a iniciar sesión
					</Link>
				</div>
			</main>
		);
	}
	return (
		<RolProvider rol={user.role}>
			<AdminLayout userRole={user.role}>{children}</AdminLayout>
		</RolProvider>
	);
}
