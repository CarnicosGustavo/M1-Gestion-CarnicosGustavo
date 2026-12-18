"use client";

import { Button } from "@finopenpos/ui/components/button";
import { Card, CardContent, CardFooter } from "@finopenpos/ui/components/card";
import { Input } from "@finopenpos/ui/components/input";
import { Label } from "@finopenpos/ui/components/label";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { CLIENT_NAME, PROJECT_CREDIT } from "@/lib/constants";
import { signup } from "./actions";

export default function SignupForm() {
	const t = useTranslations("signup");
	const searchParams = useSearchParams();
	const created = searchParams.get("created") === "1";
	const error = searchParams.get("error");

	return (
		<div className="flex min-h-screen flex-col items-center justify-center bg-background">
			<div className="mx-auto w-full max-w-md space-y-6">
				<div className="flex flex-col items-center space-y-2">
					<div className="text-center font-semibold text-lg">{CLIENT_NAME}</div>
					<h2 className="font-bold text-2xl">{t("title")}</h2>
					<p className="text-muted-foreground text-sm">{t("subtitle")}</p>
				</div>
				<Card>
					<form>
						<CardContent className="mt-4 space-y-4">
							<div className="grid gap-2">
								<Label htmlFor="name">{t("name")}</Label>
								<Input
									id="name"
									name="name"
									type="text"
									placeholder={t("namePlaceholder")}
									required
									autoComplete="name"
								/>
							</div>
							<div className="grid gap-2">
								<Label htmlFor="email">{t("email")}</Label>
								<Input
									id="email"
									name="email"
									type="email"
									placeholder={t("emailPlaceholder")}
									required
									autoComplete="email"
								/>
							</div>
							<div className="grid gap-2">
								<Label htmlFor="password">{t("password")}</Label>
								<Input
									id="password"
									name="password"
									type="password"
									placeholder={t("passwordPlaceholder")}
									minLength={8}
									required
									autoComplete="new-password"
								/>
							</div>
							<div className="grid gap-2">
								<Label htmlFor="role">Rol</Label>
								<select
									id="role"
									name="role"
									defaultValue=""
									required
									className="h-9 rounded-md border border-input bg-transparent px-3 text-sm"
								>
									<option value="" disabled>
										Elige un rol
									</option>
									<option value="cajero">Cajero</option>
									<option value="almacen">Almacén</option>
									<option value="admin">Administrador</option>
								</select>
							</div>
							{created && (
								<p className="text-green-600 text-sm">Usuario creado.</p>
							)}
							{error && (
								<p className="text-destructive text-sm">
									{error === "forbidden"
										? "Solo un administrador puede crear usuarios."
										: error === "invalid-role"
											? "Elige un rol válido: administrador, almacén o cajero."
											: "No se pudo crear el usuario (¿correo ya registrado o contraseña inválida?)."}
								</p>
							)}
						</CardContent>
						<CardFooter className="flex flex-col gap-4">
							<Button className="w-full" formAction={signup}>
								{t("submit")}
							</Button>
							<p className="text-center text-muted-foreground text-sm">
								<Link
									href="/admin"
									className="text-primary underline-offset-4 hover:underline"
								>
									Volver al panel
								</Link>
							</p>
						</CardFooter>
					</form>
				</Card>
				<div className="text-center text-muted-foreground text-xs">
					{PROJECT_CREDIT}
				</div>
			</div>
		</div>
	);
}
