import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployGaps, prepareEnvFile, type PrepareOptions } from "../../bin/lib/prepare-env";

const complete = {
	APP_BASE_URL: "https://app-preview.acme.workers.dev",
	CLI_API_URL_PREVIEW: "https://app-preview.acme.workers.dev",
	BETTER_AUTH_SECRET: "a",
	CLI_API_KEY: "b",
	D1_DATABASE_ID: "c",
};
const d1Id = "YOUR_PREVIEW_D1_DATABASE_ID";

describe("deployGaps", () => {
	it("finds nothing to do in a complete file on workers.dev", () => {
		expect(deployGaps(complete, "preview", { d1Id, routeHost: "" })).toEqual({ missing: false, missingUrl: false, domain: undefined });
	});

	it("notices the template's URLs, empty secrets and a missing database", () => {
		expect(deployGaps({ ...complete, CLI_API_URL_PREVIEW: "https://preview.example.com" }, "preview", { d1Id, routeHost: "" })).toMatchObject({ missing: true, missingUrl: true });
		expect(deployGaps({ ...complete, BETTER_AUTH_SECRET: "" }, "preview", { d1Id, routeHost: "" })).toMatchObject({ missing: true, missingUrl: false });
		expect(deployGaps({ ...complete, D1_DATABASE_ID: "" }, "preview", { d1Id, routeHost: "" }).missing).toBe(true);
	});

	it("does not ask for CLI_API_KEY", () => {
		expect(deployGaps({ ...complete, CLI_API_KEY: "" }, "preview", { d1Id, routeHost: "" }).missing).toBe(false);
	});

	it("needs no D1 id when wrangler.toml has it, or there is no D1", () => {
		const values = { ...complete, D1_DATABASE_ID: "" };
		expect(deployGaps(values, "preview", { d1Id: "real-id", routeHost: "" }).missing).toBe(false);
		expect(deployGaps(values, "preview", { routeHost: "" }).missing).toBe(false);
	});

	it("reports a domain only when no route attaches it", () => {
		const values = { ...complete, APP_BASE_URL: "https://preview.acme.io", CLI_API_URL_PREVIEW: "https://preview.acme.io" };
		expect(deployGaps(values, "preview", { d1Id, routeHost: "" }).domain).toBe("preview.acme.io");
		expect(deployGaps(values, "preview", { d1Id, routeHost: "preview.acme.io" }).domain).toBeUndefined();
	});
});

describe("prepareEnvFile", () => {
	const cwd = process.cwd();
	let dir: string;
	let calls: string[];
	const options = (o: Partial<PrepareOptions> = {}): PrepareOptions => ({
		token: "t",
		accountId: "acc",
		env: "preview",
		workerName: "app-preview",
		dryRun: false,
		report: { ok: () => {}, note: () => {}, change: () => {} },
		...o,
	});
	const respond = (subdomain: string) =>
		vi.stubGlobal("fetch", async (url: string, init: { method: string }) => {
			calls.push(`${init.method} ${new URL(url).pathname.split("/acc/")[1]}`);
			const result = url.endsWith("/workers/subdomain") ? { subdomain } : init.method === "POST" ? { uuid: "new-db" } : [];
			return new Response(JSON.stringify({ success: true, result }));
		});

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "prepare-env-"));
		mkdirSync(join(dir, "env"));
		writeFileSync(join(dir, "env/preview.env.template"), readFileSync(join(cwd, "env/preview.env.template")));
		writeFileSync(join(dir, "wrangler.toml"), `name = "app"\n[[env.preview.d1_databases]]\nbinding = "DB"\ndatabase_name = "app-preview"\ndatabase_id = "${d1Id}"\n`);
		process.chdir(dir);
		calls = [];
		respond("acme");
	});
	afterEach(() => {
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
		vi.unstubAllGlobals();
	});

	it("creates a deployable file from the template, with no domain", async () => {
		await prepareEnvFile(options());
		const file = readFileSync(".env.preview", "utf-8");
		expect(file).toContain("APP_BASE_URL=https://app-preview.acme.workers.dev\n");
		expect(file).toContain("CLI_API_URL_PREVIEW=https://app-preview.acme.workers.dev\n");
		expect(file).toMatch(/^BETTER_AUTH_SECRET=.{40,}$/m);
		expect(file).toMatch(/^CLI_API_KEY=.{40,}$/m);
		expect(file).toContain("D1_DATABASE_ID=new-db");
	});

	it("replaces a domain that is not attached yet, and keeps the rest", async () => {
		writeFileSync(".env.preview", "APP_BASE_URL=https://p.acme.io\nCLI_API_URL_PREVIEW=https://p.acme.io\nBETTER_AUTH_SECRET=mine\nCLI_API_KEY=mine\nD1_DATABASE_ID=db\n");
		await prepareEnvFile(options({ pendingDomain: "p.acme.io" }));
		const url = "https://app-preview.acme.workers.dev";
		expect(readFileSync(".env.preview", "utf-8")).toBe(`APP_BASE_URL=${url}\nCLI_API_URL_PREVIEW=${url}\nBETTER_AUTH_SECRET=mine\nCLI_API_KEY=mine\nD1_DATABASE_ID=db\n`);
	});

	it("uses the hostname of a route, which turns workers.dev off", async () => {
		await prepareEnvFile(options({ routeHost: "p.acme.io" }));
		expect(readFileSync(".env.preview", "utf-8")).toContain("APP_BASE_URL=https://p.acme.io\n");
	});

	it("stops before creating a database when there is no workers.dev subdomain", async () => {
		respond("");
		await expect(prepareEnvFile(options())).rejects.toThrow(/workers\.dev subdomain/);
		expect(calls).toEqual(["GET workers/subdomain"]);
	});

	it("generates no secret for a Worker that is already live", async () => {
		await prepareEnvFile(options({ keepSecrets: true }));
		expect(readFileSync(".env.preview", "utf-8")).toMatch(/^CLI_API_KEY=$/m);
	});

	it("creates nothing on a dry run", async () => {
		await prepareEnvFile(options({ dryRun: true }));
		expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
		expect(() => readFileSync(".env.preview")).toThrow();
	});
});
