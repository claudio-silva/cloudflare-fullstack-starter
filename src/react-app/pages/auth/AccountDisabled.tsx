import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Ban } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Logo } from "@/components/Logo";
import { AuthBackdrop } from "@/components/auth/AuthBackdrop";
import { authClient } from "@/lib/auth/client";
import { t } from "@/lib/i18n";
import { ACCOUNT_ENDED_TYPE_DELETED, parseAccountEndedType } from "../../../shared/account-status";

/** Public page for an account that was disabled (`?type=0`, also when absent) or removed (`?type=1`). A navigation, not a dialog: the old page's state is dropped on purpose. */
export function AccountDisabled() {
	const [leaving, setLeaving] = useState(false);
	const [params] = useSearchParams();
	const removed = parseAccountEndedType(params.get("type")) === ACCOUNT_ENDED_TYPE_DELETED;
	const prefix = removed ? "accountRemoved" : "accountDisabled";

	const backToSignIn = async () => {
		setLeaving(true);
		try {
			// Clears the dead session cookie; otherwise "/" would bounce straight back here.
			await authClient.signOut();
		} catch {
			// Nothing to do: we leave anyway.
		}
		window.location.replace("/");
	};

	return (
		<div className="min-h-screen flex flex-col items-center justify-center py-4 px-4">
			<AuthBackdrop />
			<Card className="w-full max-w-md shadow-2xl">
				<CardHeader className="space-y-6">
					<div className="flex justify-center">
						<Logo className="h-12 w-auto" />
					</div>
					<CardTitle className="text-center">{t(`${prefix}.title`)}</CardTitle>
				</CardHeader>
				<CardContent className="space-y-4">
					<Alert>
						<Ban className="h-5 w-5 -translate-x-1 -translate-y-1" />
						<AlertDescription>{t(`${prefix}.body`)}</AlertDescription>
					</Alert>
					<div className="flex justify-center">
						<Button className="w-1/2" disabled={leaving} onClick={() => void backToSignIn()}>
							{t(`${prefix}.back`)}
						</Button>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
