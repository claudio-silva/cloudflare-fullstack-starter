/**
 * Which redirect rule `bin/maintenance.ts` may write, given the zone's current
 * redirect ruleset. Pure, so the decision is tested without Cloudflare.
 *
 * The zone can be shared with other apps, and each environment of this app has
 * its own rule, told apart by its description (the marker). The script only
 * ever adds or changes that one rule through the single-rule endpoints, never
 * by rewriting the ruleset, so other rules are never sent back to Cloudflare:
 * https://developers.cloudflare.com/ruleset-engine/rulesets-api/add-rule/ and
 * https://developers.cloudflare.com/ruleset-engine/rulesets-api/update-rule/
 */

export type RedirectRule = {
	id?: string;
	description?: string;
	expression?: string;
	enabled?: boolean;
	[k: string]: unknown;
};

/** The marker of the rule one environment of one app owns. */
export function maintenanceMarker(app: string, env: string): string {
	return `maintenance (${app}-${env}, managed by bin/maintenance.ts)`;
}

/**
 * The marker earlier versions gave every environment alike, so toggling one
 * replaced the other's rule. A rule still carrying it is adopted (renamed to
 * the new marker) by the environment whose hostname its expression targets.
 */
export const LEGACY_MARKER = "maintenance (managed by bin/maintenance.ts)";

/** Hostnames an expression matches through `http.host eq "<host>"`. */
export function expressionHosts(expression: string | undefined): string[] {
	if (!expression) return [];
	return [...expression.matchAll(/http\.host\s+eq\s+"([^"]+)"/g)].map((m) => m[1]);
}

export type MaintenancePlan =
	| { kind: "create" }
	| { kind: "update"; ruleId: string; rule: RedirectRule }
	| { kind: "adopt-legacy"; ruleId: string; rule: RedirectRule };

/**
 * Create our rule, update it, or adopt a legacy-marker rule that targets
 * exactly this hostname. A legacy rule for any other hostname belongs to the
 * other environment, or to another app on the zone, and is left alone.
 * Ambiguity throws rather than guessing which rule to change.
 */
export function planMaintenanceWrite(
	rules: readonly RedirectRule[],
	{ marker, hostname }: { marker: string; hostname: string },
): MaintenancePlan {
	const ours = rules.filter((r) => r.description === marker);
	if (ours.length > 1) {
		throw new Error(`${ours.length} rules carry the marker "${marker}"; remove the extra ones in the Cloudflare dashboard.`);
	}
	if (ours.length === 1) {
		if (!ours[0].id) throw new Error(`The rule "${marker}" has no id in the API response.`);
		return { kind: "update", ruleId: ours[0].id, rule: ours[0] };
	}
	const legacy = rules.filter((r) => {
		if (r.description !== LEGACY_MARKER) return false;
		const hosts = expressionHosts(r.expression);
		return hosts.length === 1 && hosts[0] === hostname;
	});
	if (legacy.length > 1) {
		throw new Error(`${legacy.length} legacy maintenance rules target ${hostname}; remove the extra ones in the Cloudflare dashboard.`);
	}
	if (legacy.length === 1) {
		if (!legacy[0].id) throw new Error(`The legacy maintenance rule for ${hostname} has no id in the API response.`);
		return { kind: "adopt-legacy", ruleId: legacy[0].id, rule: legacy[0] };
	}
	return { kind: "create" };
}
