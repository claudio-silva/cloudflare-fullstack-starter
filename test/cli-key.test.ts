import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { app } from "../src/worker/index";

const call = (path: string, key: string, vars: { CLI_API_KEY?: string; DEPLOY_KEY?: string }) =>
	app.request(path, { headers: { "x-api-key": key } }, { ...env, CLI_API_KEY: undefined, ...vars });

describe("DEPLOY_KEY", () => {
	it("opens the migration endpoints with no CLI_API_KEY on the Worker", async () => {
		for (const path of ["/api/cli/migrations", "/api/cli/migrations/pending", "/api/cli/backup/info"]) {
			expect((await call(path, "deploy", { DEPLOY_KEY: "deploy" })).status, path).toBe(200);
		}
	});

	it("does not open user management", async () => {
		expect((await call("/api/cli/users", "deploy", { DEPLOY_KEY: "deploy" })).status).toBe(500);
		expect((await call("/api/cli/users", "deploy", { DEPLOY_KEY: "deploy", CLI_API_KEY: "cli" })).status).toBe(401);
		expect((await call("/api/cli/login-events", "deploy", { DEPLOY_KEY: "deploy", CLI_API_KEY: "cli" })).status).toBe(401);
	});

	it("leaves CLI_API_KEY working everywhere, and refuses wrong or empty keys", async () => {
		const both = { DEPLOY_KEY: "deploy", CLI_API_KEY: "cli" };
		expect((await call("/api/cli/users", "cli", both)).status).toBe(200);
		expect((await call("/api/cli/migrations", "cli", both)).status).toBe(200);
		expect((await call("/api/cli/migrations", "wrong", both)).status).toBe(401);
		expect((await call("/api/cli/migrations", "", { DEPLOY_KEY: "" })).status).toBe(500);
	});
});
