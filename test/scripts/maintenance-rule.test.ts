import { describe, expect, it } from "vitest";
import {
	expressionHosts,
	LEGACY_MARKER,
	maintenanceMarker,
	planMaintenanceWrite,
	type MaintenancePlan,
	type RedirectRule,
} from "../../bin/lib/maintenance-rule";

const APP = "app";
const PROD = "app.example.com";
const PREVIEW = "app.preview.example.com";
const expr = (host: string) => `(http.host eq "${host}" and not starts_with(http.request.uri.path, "/api/cli/"))`;
const prodMarker = maintenanceMarker(APP, "production");
const brief = (plan: MaintenancePlan) => (plan.kind === "create" ? plan.kind : `${plan.kind} ${plan.ruleId}`);

describe("maintenance rule plan", () => {
	it("gives each environment its own marker", () => {
		expect(maintenanceMarker(APP, "preview")).not.toBe(prodMarker);
		expect(maintenanceMarker("other", "production")).not.toBe(prodMarker);
	});

	it("reads the hosts an expression targets", () => {
		expect(expressionHosts(expr(PROD))).toEqual([PROD]);
		expect(expressionHosts(undefined)).toEqual([]);
	});

	it("creates the rule when the ruleset has none of ours", () => {
		const rules: RedirectRule[] = [{ id: "x", description: "another app's rule", expression: expr("other.example.com") }];
		expect(planMaintenanceWrite(rules, { marker: prodMarker, hostname: PROD })).toEqual({ kind: "create" });
	});

	it("updates our own rule, ignoring the other environment's", () => {
		const rules: RedirectRule[] = [
			{ id: "p", description: maintenanceMarker(APP, "preview"), expression: expr(PREVIEW) },
			{ id: "o", description: prodMarker, expression: expr(PROD) },
		];
		expect(brief(planMaintenanceWrite(rules, { marker: prodMarker, hostname: PROD }))).toBe("update o");
	});

	it("adopts a legacy-marker rule that targets this hostname", () => {
		const rules: RedirectRule[] = [{ id: "l", description: LEGACY_MARKER, expression: expr(PROD), enabled: true }];
		expect(brief(planMaintenanceWrite(rules, { marker: prodMarker, hostname: PROD }))).toBe("adopt-legacy l");
	});

	it("leaves a legacy-marker rule for another hostname alone", () => {
		const rules: RedirectRule[] = [
			{ id: "l1", description: LEGACY_MARKER, expression: expr(PREVIEW) },
			{ id: "l2", description: LEGACY_MARKER, expression: expr("app.other-app.example.com") },
		];
		expect(planMaintenanceWrite(rules, { marker: prodMarker, hostname: PROD })).toEqual({ kind: "create" });
	});

	it("does not take a legacy hostname as a prefix of a longer one", () => {
		const rules: RedirectRule[] = [{ id: "l", description: LEGACY_MARKER, expression: expr(`x${PROD}`) }];
		expect(planMaintenanceWrite(rules, { marker: prodMarker, hostname: PROD })).toEqual({ kind: "create" });
	});

	it("prefers our marker over a legacy rule for the same host", () => {
		const rules: RedirectRule[] = [
			{ id: "l", description: LEGACY_MARKER, expression: expr(PROD) },
			{ id: "o", description: prodMarker, expression: expr(PROD) },
		];
		expect(brief(planMaintenanceWrite(rules, { marker: prodMarker, hostname: PROD }))).toBe("update o");
	});

	it("refuses to guess between duplicates", () => {
		const ours: RedirectRule[] = [
			{ id: "a", description: prodMarker },
			{ id: "b", description: prodMarker },
		];
		expect(() => planMaintenanceWrite(ours, { marker: prodMarker, hostname: PROD })).toThrow();
		const legacy: RedirectRule[] = [
			{ id: "a", description: LEGACY_MARKER, expression: expr(PROD) },
			{ id: "b", description: LEGACY_MARKER, expression: expr(PROD) },
		];
		expect(() => planMaintenanceWrite(legacy, { marker: prodMarker, hostname: PROD })).toThrow();
	});
});
