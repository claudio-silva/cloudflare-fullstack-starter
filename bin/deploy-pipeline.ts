#!/usr/bin/env tsx
/**
 * The deploy itself: build, migrate, deploy, migrate. Run locally by
 * `deploy-production` in `manual` mode (or with `--local`), and by CI in the
 * other two modes — one sequence, so a CI deploy and a laptop deploy cannot
 * drift apart.
 *
 * Order is not a style choice. It follows from expand/contract:
 *
 *   migrate expand     ← before the deploy: the old code ignores new columns
 *   wrangler deploy
 *   migrate contract   ← after it: the new code no longer uses them
 *
 * Putting every migration after the deploy, as earlier versions did, runs the
 * new code against the old schema — the one direction that reliably breaks.
 *
 * A `breaking` migration cannot be made to fit either order, so it gets a
 * window instead:
 *
 *   wrangler deploy --var MAINTENANCE:1   ← app answers 503 in place
 *   migrate
 *   wrangler deploy                        ← var gone, app back
 *
 * So does a release that brings new migrations of any kind but `contract`.
 * Migrations run inside the Worker, and the one serving traffic only knows
 * those bundled with it: the new ones can only be applied by the new code
 * (bin/lib/migration-plan.ts). `contract` ones need no window, since they
 * run after the deploy anyway.
 *
 * The window is a Worker var rather than the zone-level redirect because the
 * var keeps the URL, returns a real 503 with Retry-After, and lets the client
 * replay the request (src/react-app/lib/http/maintenance.ts). It needs a deploy to
 * flip, which is free here: we are deploying anyway. The zone redirect stays
 * for emergencies, where the Worker may be the thing that is broken.
 *
 * If anything fails the window stays OPEN on purpose, so nobody reaches a
 * half-migrated database, and a report goes out by email.
 *
 * The very first deploy of an environment has no Worker to ask about pending
 * migrations, and nobody to serve while the schema is created, so it deploys
 * first, with the secrets uploaded alongside the code, then applies every
 * migration. From a laptop, what `.env.<env>` still lacks is filled in before
 * that (bin/lib/prepare-env.ts), so no domain is needed: the app gets its
 * workers.dev address.
 *
 * Usage:
 *   tsx bin/deploy-pipeline.ts --env <preview|production> [--skip-build] [--dry-run]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CliKeyError, connectToDatabase } from "../src/cli/utils/db";
import { loadDeployConfig, type DeployEnv } from "./lib/deploy-config";
import { askWithDeployKey, createDeployKey, putDeployKey } from "./lib/deploy-key";
import { prepareForDeploy } from "./lib/prepare-env";
import { resolveBuildInfo } from "./lib/build-info";
import { checkReleaseTag } from "./lib/release-tag";
import { resolveWorkerName, workerExists } from "./lib/worker";
import { isPlaceholder } from "./lib/setup-ci";
import { config } from "../src/config";
import { planMigrations, type LocalMigration } from "./lib/migration-plan";
import type { MigrationStatus } from "../src/shared/migration-types";

type Stage = "build" | "migrate-expand" | "migrate-breaking" | "deploy" | "migrate-contract";

const isCi = () => Boolean(process.env.WORKERS_CI || process.env.CI);

function run(command: string, args: string[]): void {
	console.log(`  $ ${command} ${args.join(" ")}`);
	execFileSync(command, args, { stdio: "inherit" });
}

/** Deploy the current build, optionally with the app taken out of service. */
function deployWorker(inMaintenance: boolean, secretsFile?: string): void {
	run("npx", [
		"wrangler",
		"deploy",
		...(inMaintenance ? ["--var", "MAINTENANCE:1"] : []),
		...(secretsFile ? ["--secrets-file", secretsFile] : []),
	]);
}

/** Compare `vX.Y.Z` style versions, ignoring any build metadata. */
function compareVersions(a: string, b: string): number {
	const parse = (v: string) => v.replace(/^v/, "").split("+")[0].split(".").map(Number);
	const [a1, a2, a3] = parse(a);
	const [b1, b2, b3] = parse(b);
	return a1 - b1 || a2 - b2 || a3 - b3;
}

/**
 * The migrations this checkout bundles. Imported at run time, through a path
 * the compiler does not follow: typechecking them here would pull the Worker's
 * types into the CLI's.
 */
async function releaseMigrations(): Promise<Record<string, LocalMigration>> {
	const path = "../src/worker/db/migrations/index.ts";
	const { createMigrations } = (await import(path)) as { createMigrations: (kind: "sqlite") => Record<string, LocalMigration> };
	return createMigrations("sqlite");
}

async function liveVersion(env: DeployEnv): Promise<string | null> {
	const { getApiBaseUrl } = await import("../src/cli/utils/db");
	try {
		const body = (await (await fetch(`${getApiBaseUrl(env)}/api/`)).json()) as { version?: string };
		return body.version ?? null;
	} catch {
		return null;
	}
}

async function reportFailure(env: DeployEnv, stage: Stage, error: unknown): Promise<void> {
	const { version } = resolveBuildInfo(undefined, env);
	try {
		// Connecting first is what loads .env.<env> into process.env, which is
		// where the URL and CLI_API_KEY come from outside CI.
		await connectToDatabase(env);
		const { getApiBaseUrl } = await import("../src/cli/utils/db");
		const res = await fetch(`${getApiBaseUrl(env)}/api/cli/deploy-report`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-api-key": process.env.DEPLOY_KEY || process.env.CLI_API_KEY || "" },
			body: JSON.stringify({ environment: env, version, stage, error: String(error) }),
		});
		const body = (await res.json().catch(() => ({}))) as { sent?: boolean; reason?: string };
		console.error(body.sent ? "  (failure report sent by email)" : `  (no email report: ${body.reason ?? "unknown"})`);
	} catch {
		console.error("  (could not send the failure report; the CI failure is still the signal)");
	}
}

/** First deploy of an environment: nothing to keep serving, so deploy (secrets included), then the schema. */
async function firstDeploy(env: DeployEnv, workerName: string, skipBuild: boolean, dryRun: boolean): Promise<void> {
	console.log(`First deploy of ${env}: Worker "${workerName}" does not exist yet.`);
	console.log("  Order: build, deploy with the secrets, every migration");
	if (dryRun) {
		console.log("(dry run — nothing changed)");
		return;
	}
	let stage: Stage = "build";
	try {
		if (!skipBuild) {
			if (!isCi()) run("npx", ["tsx", "bin/sync-build-vars.ts", env]);
			run("npm", ["run", `build:${env}`]);
		}
		stage = "deploy";
		// The secrets go up with the first version: put afterwards, they would
		// make a second one, and the migrations could reach the first. Among them
		// is this deploy's own key. CI does not hold the .env files: only the key.
		const secretsFile = resolve(".wrangler", `first-deploy-secrets.${env}.json`);
		mkdirSync(dirname(secretsFile), { recursive: true });
		try {
			if (!isCi()) run("npx", ["tsx", "bin/sync-secrets.ts", env, "--to-file", secretsFile]);
			const secrets = existsSync(secretsFile) ? (JSON.parse(readFileSync(secretsFile, "utf-8")) as Record<string, string>) : {};
			writeFileSync(secretsFile, JSON.stringify({ ...secrets, DEPLOY_KEY: createDeployKey() }), { mode: 0o600 });
			deployWorker(false, secretsFile);
		} finally {
			rmSync(secretsFile, { force: true });
		}
		if (isCi()) console.log(`  CI does not have the Worker's secrets. Send them from your machine: npm run sync-env -- ${env} --force`);
		stage = "migrate-expand";
		run("npx", ["tsx", "bin/db.ts", "migrate", "--env", env, "--wait-for-deploy"]);
	} catch {
		// The failing command has printed its own error. Running this again is
		// safe: if the deploy went through, the next run is an ordinary one.
		console.error(`\n✗ First deploy of ${env} failed at "${stage}".`);
		process.exit(1);
	}
	const { getApiBaseUrl } = await import("../src/cli/utils/db");
	console.log(`✓ ${env} deployed for the first time: ${getApiBaseUrl(env)}`);
	console.log("  Create an account to sign in with (already verified, so no email is needed):");
	console.log(`    npm run auth create-user -- --env ${env} -u you@example.com -p <password> -r admin`);
	if (!process.env.CLI_API_KEY) {
		console.log(`  That command needs a CLI_API_KEY: set one in .env.${env}, then npm run sync-env -- ${env}`);
	}
	if (isPlaceholder(config.email.fromAddress)) {
		console.log("  Sign-up and password reset need email, which needs a sending domain (docs/EMAIL.md).");
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const envIdx = args.indexOf("--env");
	const env = (envIdx === -1 ? "production" : args[envIdx + 1]) as DeployEnv;
	if (env !== "preview" && env !== "production") throw new Error(`Unknown environment "${env}"`);

	// CI deploys switched off (deploy.config.ts mode "manual"). Ends green, so a
	// CI that runs this without bin/ci-deploy-guard.ts first does not fail.
	if (isCi() && loadDeployConfig(env).mode === "manual") {
		console.log('CI deploys are OFF: deploy.config.ts has mode "manual". Nothing was deployed.');
		return;
	}
	const skipBuild = args.includes("--skip-build");
	const dryRun = args.includes("--dry-run");

	// A production deploy is a release: CI deploys only a commit carrying the
	// tag of its version, which only `deploy:production` creates. A push to the
	// deployment branch made any other way fails here, before touching anything.
	if (isCi() && env === "production") {
		const { version } = resolveBuildInfo(undefined, env);
		const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
		const check = checkReleaseTag(version, head);
		if (!check.ok) {
			throw new Error(`Not a release: ${check.reason}. Production is deployed with npm run deploy:production.`);
		}
		console.log(check.note ? `Release tag: ${check.note}` : `Release tag: v${version} ✓`);
	}

	// Before anything reads .env.<env>: fill in what a first deploy lacks. CI has no .env files.
	if (!isCi()) await prepareForDeploy(env, dryRun);

	const client = await connectToDatabase(env);
	let migrations: MigrationStatus[];
	let keyRefused = false;
	try {
		migrations = await client.migrations();
	} catch (error) {
		// Only a Worker that certainly does not exist means a first deploy. One
		// that exists but does not answer is a real problem, not a fresh start.
		const workerName = resolveWorkerName("wrangler.toml", env);
		if (workerExists(workerName) === false) return firstDeploy(env, workerName, skipBuild, dryRun);
		// No CLI_API_KEY the Worker accepts: that is the CLI's business, not the deploy's, which brings its own key.
		if (!(error instanceof CliKeyError)) throw error;
		if (dryRun) {
			console.log(`Deploying ${env}`);
			console.log("  Pending migrations: unknown (the Worker accepts no CLI_API_KEY from here; a real run gives it a key of its own)");
			return console.log("(dry run — nothing changed)");
		}
		console.log(`No CLI_API_KEY that ${workerName} accepts; giving it a key for this deploy …`);
		keyRefused = true;
		putDeployKey(workerName);
		const answer = await askWithDeployKey(() => client.migrations());
		if (!answer) console.log("  The running version is older than deploy keys and cannot list its migrations: deploying in a maintenance window, so the new one does.");
		migrations = answer ?? [];
	}
	// The running Worker reports what it knows; this checkout adds what the release brings.
	const plan = planMigrations(migrations, await releaseMigrations());
	const { pending } = plan;
	const contract = plan.byKind("contract");

	console.log(`Deploying ${env}`);
	console.log(
		pending.length === 0
			? "  Pending migrations: none"
			: `  Pending migrations: ${pending.map((m) => `${m.name} (${m.compatibility}${m.newInRelease ? ", new in this release" : ""})`).join(", ")}`,
	);

	// A contract migration that lands before the release which stopped using the
	// column is the classic outage. The check turns that from discipline into
	// something the pipeline refuses to get wrong.
	if (contract.length > 0) {
		const live = await liveVersion(env);
		for (const m of contract) {
			if (!m.safeSince) throw new Error(`${m.name} is "contract" but declares no safeSince.`);
			if (live && compareVersions(live, m.safeSince) < 0) {
				throw new Error(
					`${m.name} needs production to be at least ${m.safeSince}, but ${env} serves ${live}. ` +
						"Ship that release first, then this migration.",
				);
			}
		}
	}

	const needsWindow = plan.windowReason !== null;
	console.log(
		needsWindow
			? `  Maintenance window: YES — ${plan.windowReason}`
			: "  Maintenance window: no (nothing breaking, nothing new)",
	);
	if (dryRun) {
		console.log("(dry run — nothing changed)");
		return;
	}

	let stage: Stage = "build";
	try {
		if (!skipBuild) {
			// CI builds before this runs; locally we also push secrets and build vars.
			if (!isCi()) {
				// A refused key means the Worker's secrets are not this file's, whatever the stored hash says.
				run("npx", ["tsx", "bin/sync-secrets.ts", env, ...(keyRefused ? ["--force"] : [])]);
				run("npx", ["tsx", "bin/sync-build-vars.ts", env]);
			}
			run("npm", ["run", `build:${env}`]);
		}

		if (needsWindow) {
			// Take the app down first: a breaking migration suits neither order, and
			// a new one can only be applied by the new code, so everything happens
			// behind the window.
			stage = "deploy";
			deployWorker(true);

			// The new code applies them, so wait until it is the one answering.
			stage = "migrate-breaking";
			run("npx", ["tsx", "bin/db.ts", "migrate", "--env", env, "--safe", "--wait-for-deploy", "--only", "expand"]);
			run("npx", ["tsx", "bin/db.ts", "migrate", "--env", env, "--safe", "--wait-for-deploy", "--only", "breaking"]);

			stage = "deploy";
			deployWorker(false);
		} else {
			stage = "migrate-expand";
			run("npx", ["tsx", "bin/db.ts", "migrate", "--env", env, "--safe", "--only", "expand"]);

			stage = "deploy";
			deployWorker(false);
		}

		if (contract.length > 0) {
			stage = "migrate-contract";
			run("npx", [
				"tsx",
				"bin/db.ts",
				"migrate",
				"--env",
				env,
				"--safe",
				"--wait-for-deploy",
				"--only",
				"contract",
			]);
		}
	} catch (error) {
		console.error(`\n✗ Deploy to ${env} failed at "${stage}".`);
		if (needsWindow) {
			console.error("  The app is still in maintenance, on purpose: nobody reaches a half-migrated");
			console.error(`  database. Inspect with: npm run db -- journal --env ${env}`);
			console.error("  Bring it back with:     npx wrangler deploy   (without --var MAINTENANCE:1)");
		}
		await reportFailure(env, stage, error);
		process.exit(1);
	}

	console.log(`✓ ${env} deployed.`);
}

main().catch((error: unknown) => {
	console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
