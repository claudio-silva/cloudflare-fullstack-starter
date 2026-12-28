#!/usr/bin/env tsx
/**
 * Cut a production release.
 *
 * Whatever `deployConfig.mode` says, **the release is always started by this
 * command**, and always carries a version tag. A merge into the deployment
 * branch with no tag deploys nothing: the CI deploy refuses a commit without
 * its tag (bin/lib/release-tag.ts). That is deliberate: an automated deploy
 * triggered by a bare push puts code online with no version attached to it,
 * and two different builds then answer to the same version number.
 *
 *   manual          build, migrate and deploy from this machine, then tag.
 *                   The tag follows success, because there is no trigger to arm.
 *   workers-builds  push main, wait for its CI, push the tag, sync the
 *                   build variables and secrets of .env.production, promote
 *                   the branch, then let Cloudflare build. The tag precedes
 *                   the deploy because it is what the build checks.
 *   external-ci     same, with your own CI doing the build (the build
 *                   variables are Workers Builds', so only secrets apply).
 *
 * In every mode, a commit whose CI failed is not released (GitHub Actions,
 * read through `gh`; see bin/lib/ci-checks.ts). In the CI modes the release
 * commit itself is waited for too, before the branch is promoted, so that a
 * deployment branch protected by required checks accepts it.
 *
 * On GitHub, the version then gets a release page (bin/lib/github-release.ts).
 *
 * `--local` forces the manual path in any mode, for when you want to watch a
 * release happen rather than read about it afterwards.
 *
 * The version lives in package.json, not in the tag, so every builder — this
 * script, Workers Builds, GitLab CI — produces the same value. The tag only
 * marks the commit that carries it. The field is `version`, or
 * `starter.version` with `APP_VERSION_FROM=starter`: that is how the starter
 * releases itself while `version` stays at the 0.0.1 new projects start from.
 *
 * The product website, when the project has one (docs/WEBSITE.md), is a
 * separate Worker with no version of its own: `--website-only` deploys just
 * it, cutting no release, and `--with-website` deploys it after the app's
 * release is live.
 *
 * NEVER run this against production without explicit approval.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cloudflareCredentials, loadDeployConfig, parseEnvFile } from "./lib/deploy-config";
import { readVersion, versionField } from "./lib/build-info";
import { publishGithubRelease } from "./lib/github-release";
import { waitForChecks } from "./lib/ci-checks";
import { nextVersion as computeNextVersion, upgradingHeadVersion, type BumpKind } from "./lib/release-version";
import { resolveWorkerName } from "./lib/worker";
import { ensureBuildStarted, followBuild } from "./lib/workers-builds";
import { resolve } from "node:path";
import { deployWebsite } from "./deploy-website";
import { detachAdvice, inheritedFromStarter } from "./lib/project-git";
import { createInterface } from "node:readline";

const ENV = "production" as const;

function git(args: string[]): string {
	return execFileSync("git", args, { encoding: "utf-8" }).trim();
}

function run(command: string, args: string[]): void {
	console.log(`  $ ${command} ${args.join(" ")}`);
	execFileSync(command, args, { stdio: "inherit" });
}

function die(message: string): never {
	console.error(`deploy-production: ${message}`);
	process.exit(1);
}

function usage(): void {
	console.log(`Usage: npm run deploy:production -- [options]

  --patch | --minor | --major   Bump kind (default: --patch); ignored while package.json
                                is ahead of the latest tag, which is released as-is.
                                A new major (before 1.0.0, a new minor) reloads every
                                open tab at once: use it for incompatible API changes
  --version, -v X.Y.Z           Use this exact version
  --local                       Build and deploy from this machine, whatever the mode
  --release-only                Bump, tag and push; do not deploy or trigger CI
  --website-only                Deploy the product website alone; cut no release
  --with-website                Deploy the product website too, after the release is live
  --no-ci-check                 Release even though CI has not passed (emergencies only)
  --yes, -y                     Do not prompt
  --dry-run                     Show the plan; change nothing
  --help, -h`);
}

function nextVersion(latest: string, pkgVersion: string, kind: BumpKind): string {
	try {
		return computeNextVersion(latest, pkgVersion, kind);
	} catch (error) {
		return die(error instanceof Error ? error.message : String(error));
	}
}

async function confirm(question: string): Promise<boolean> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await new Promise<string>((done) => rl.question(question, done));
	rl.close();
	return answer.toLowerCase() === "y";
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * Wait until the deployed Worker serves the version we just released, out of
 * maintenance. `/api/` answers inside a maintenance window (it is how the
 * pipeline sees its own deploy), so the version alone does not mean the app
 * is back: `/api/ping` does, answering 503 with the maintenance header until
 * the window closes.
 */
async function waitForRelease(version: string, timeoutMs = 600_000): Promise<void> {
	const { getApiBaseUrl } = await import("../src/cli/utils/db");
	const { MAINTENANCE_HEADER } = await import("../src/shared/http-contract");
	const baseUrl = getApiBaseUrl(ENV);
	const expected = version.replace(/^v/, "");
	const deadline = Date.now() + timeoutMs;
	let seen = "no response";
	let inWindow = false;
	console.log(`Waiting for ${baseUrl} to serve ${expected} …`);
	while (Date.now() < deadline) {
		try {
			const body = (await (await fetch(`${baseUrl}/api/`, { cache: "no-store" })).json()) as { version?: string };
			seen = body.version ?? "?";
			if (seen === expected) {
				const ping = await fetch(`${baseUrl}/api/ping`, { cache: "no-store" });
				if (ping.headers.get(MAINTENANCE_HEADER) !== "1") {
					console.log(`✓ ${baseUrl} serves ${seen}${inWindow ? ", out of maintenance" : ""}`);
					return;
				}
				if (!inWindow) console.log(`  ${seen} is deployed; the app is in its maintenance window while the release migrates …`);
				inWindow = true;
			}
		} catch {
			seen = "no response";
		}
		await sleep(5_000);
	}
	die(
		inWindow
			? `${baseUrl} serves ${expected} but is still in maintenance after ${timeoutMs / 1000}s. Check the CI build: a failed migration leaves the window open on purpose (docs/DEPLOYMENT.md).`
			: `${baseUrl} still serves ${seen} after ${timeoutMs / 1000}s; expected ${expected}. Check the CI build.`,
	);
}

/**
 * Push a ref without starting a pipeline for it. `ci.skip` is GitLab's push
 * option; a host that rejects push options gets a plain push instead. Where
 * the CI still runs, its deploy job stops at bin/ci-deploy-guard.ts when the
 * mode is `manual` — `--local` in a CI mode is the one case left to it.
 */
function pushWithoutCi(ref: string): void {
	try {
		run("git", ["push", "-o", "ci.skip", "origin", ref]);
	} catch {
		run("git", ["push", "origin", ref]);
	}
}

/**
 * Refuse to release a commit whose CI failed; wait for it while it runs.
 * Returns false when there is no CI to wait for (no checks, not GitHub, no `gh`).
 */
async function requireGreenCi(sha: string, what: string, appearWithinMs = 0): Promise<boolean> {
	const { verdict, detail } = await waitForChecks(sha, { appearWithinMs });
	const short = sha.slice(0, 7);
	switch (verdict) {
		case "success":
			console.log(`✓ CI passed on ${what} (${short})`);
			return true;
		case "failure":
			return die(`CI failed on ${what} (${short}): ${detail.join(", ")}. Fix it, or pass --no-ci-check in an emergency.`);
		case "timeout":
			return die(`CI on ${what} (${short}) still running after 30 min (${detail.join(", ")}).`);
		case "none":
			console.log(`Note: no GitHub Actions checks on ${what} (${short}); not gated on CI.`);
			return false;
		case "unknown":
			console.log(`Note: cannot read the CI status of ${what} (not GitHub, or \`gh\` missing or logged out); not gated on CI.`);
			return false;
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) return usage();

	// The website carries no version and gates on nothing: it is simply deployed.
	if (args.includes("--website-only")) {
		return deployWebsite("production", { yes: args.includes("--yes") || args.includes("-y"), dryRun: args.includes("--dry-run") });
	}

	const kind = args.includes("--major") ? "major" : args.includes("--minor") ? "minor" : "patch";
	const explicit = args.includes("-v") ? args[args.indexOf("-v") + 1] : args.includes("--version") ? args[args.indexOf("--version") + 1] : "";
	const yes = args.includes("--yes") || args.includes("-y");
	const dryRun = args.includes("--dry-run");
	const forceLocal = args.includes("--local");
	const releaseOnly = args.includes("--release-only");
	const ciCheck = !args.includes("--no-ci-check");

	const cfg = loadDeployConfig(ENV);
	const mode = forceLocal ? "manual" : cfg.mode;

	// --- Preconditions -------------------------------------------------------
	// A project cloned from the template still points at it, and still carries
	// its tags: this release would push to the starter's repository and take
	// the starter's next version number. `npm run init` cuts both ties; this is
	// the net under it, because the damage is remote and hard to undo.
	const pkg = JSON.parse(readFileSync("package.json", "utf-8")) as { name?: string; version?: string; starter?: { name?: string; repo?: string; version?: string } };
	const releasingTheStarter = pkg.name === pkg.starter?.name || process.env.APP_VERSION_FROM === "starter";
	if (!releasingTheStarter && pkg.starter?.repo) {
		const inherited = inheritedFromStarter({ repo: pkg.starter.repo, version: pkg.starter.version ?? "" }, pkg.version ?? "");
		// An explicit version answers the tag half: the number is yours either way.
		const blocking = { origin: inherited.origin, tags: explicit ? [] : inherited.tags };
		if (blocking.origin || blocking.tags.length) {
			console.error(`\nThis repository is still the starter's in ways that would spoil the release:\n`);
			for (const line of detachAdvice(blocking)) console.error(`  ${line}`);
			die("fix the above (or run `npm run init`), then release again.");
		}
	}

	const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
	if (branch !== "main") die(`production releases are cut from main (on ${branch})`);
	const dirty = git(["status", "--porcelain"]);
	if (dirty) {
		console.error(dirty);
		if (!dryRun) die("working tree must be clean");
		console.error("warning: working tree not clean (would abort a real run)");
	}
	git(["fetch", "origin", "--tags", "--quiet"]);
	if (git(["rev-parse", "HEAD"]) !== git(["rev-parse", "origin/main"])) {
		die("main differs from origin/main; pull/push first");
	}

	// --- Version -------------------------------------------------------------
	// APP_VERSION_FROM decides which field is bumped, as it decides which one the
	// build reports. Exported, so the local build in manual mode agrees.
	const appVersionFrom = process.env.APP_VERSION_FROM ?? parseEnvFile(resolve(process.cwd(), `.env.${ENV}`)).APP_VERSION_FROM;
	if (appVersionFrom) process.env.APP_VERSION_FROM = appVersionFrom;
	const field = versionField(appVersionFrom);
	const originalSha = git(["rev-parse", "HEAD"]);
	const headTag = git(["tag", "--points-at", "HEAD", "--list", "v*.*.*", "--sort=-v:refname"]).split("\n")[0];
	const latest = git(["tag", "--list", "v*.*.*", "--sort=-v:refname"]).split("\n")[0];
	const pkgVersion = readVersion(JSON.parse(readFileSync("package.json", "utf-8")), field) ?? "";

	let version: string;
	let tagNeeded: boolean;
	if (headTag) {
		if (explicit && `v${explicit.replace(/^v/, "")}` !== headTag) die(`HEAD is already ${headTag}`);
		version = headTag;
		if (`v${pkgVersion}` !== version) die(`package.json ${field} (v${pkgVersion}) does not match tag ${version}`);
		tagNeeded = false;
		console.log(`HEAD is already ${version}; redeploying it.`);
	} else {
		tagNeeded = true;
		version = explicit ? `v${explicit.replace(/^v/, "")}` : nextVersion(latest, pkgVersion, kind);
		if (!/^v\d+\.\d+\.\d+$/.test(version)) die(`version must be vX.Y.Z (got ${version})`);
		// The starter's own release must match its newest UPGRADING.md entry, or
		// projects upgrading from the tag read the wrong entries.
		if ((releasingTheStarter || appVersionFrom === "starter") && existsSync("UPGRADING.md")) {
			const documented = upgradingHeadVersion(readFileSync("UPGRADING.md", "utf-8"));
			if (documented && `v${documented}` !== version) {
				die(`UPGRADING.md's newest entry is ${documented}, but this release would be ${version}. Release it as ${documented} (--version ${documented}), or fix the entry.`);
			}
		}
	}
	const needsCommit = `v${pkgVersion}` !== version;

	console.log(`Latest tag : ${latest || "<none>"}`);
	console.log(`Release    : ${version} (${git(["rev-parse", "--short", "HEAD"])})`);
	console.log(`Field      : ${field} (${pkgVersion || "unset"})`);
	console.log(`Mode       : ${mode}${forceLocal && cfg.mode !== "manual" ? ` (forced local; config says ${cfg.mode})` : ""}`);
	console.log(`Branch     : ${mode === "manual" ? "n/a" : cfg.branch}`);
	if (dryRun) {
		if (ciCheck) {
			const { verdict, detail } = await waitForChecks(originalSha, { timeoutMs: 0 });
			const state = verdict === "timeout" ? "running" : verdict;
			console.log(`CI         : ${state}${detail.length ? ` (${detail.join(", ")})` : ""}`);
		}
		return console.log("(dry run — nothing changed)");
	}
	if (!yes && !(await confirm(`Proceed with ${version}? [y/N] `))) die("aborted");

	// --- CI gate -------------------------------------------------------------
	// The commit being released must have passed CI. Checked before anything is
	// changed, so a red build costs nothing; waited for while it is still running.
	const hasCi = ciCheck && (await requireGreenCi(originalSha, "main"));

	// --- Release -------------------------------------------------------------
	if (needsCommit) {
		run("npm", ["pkg", "set", `${field}=${version.replace(/^v/, "")}`]);
		run("git", ["commit", "-qam", `Release ${version}`]);
	}

	const rollback = () => {
		if (needsCommit) {
			console.error("Deploy failed; dropping local release commit.");
			execFileSync("git", ["reset", "--hard", originalSha], { stdio: "ignore" });
		}
	};

	if (mode === "manual" && !releaseOnly) {
		// No trigger to arm, so the tag follows a successful deploy: a failed
		// release leaves no tag claiming a version that never went live.
		try {
			run("npx", ["tsx", "bin/deploy-pipeline.ts", "--env", ENV]);
		} catch {
			rollback();
			process.exit(1);
		}
	}

	// The release commit is new to CI. Promoting it before its checks finish
	// would be refused by a deployment branch that requires them, so push it
	// first and wait. If it fails, no tag is made: main is left one commit
	// ahead, and the next run releases the same version from there.
	if (mode !== "manual" && !releaseOnly && needsCommit && hasCi) {
		run("git", ["push", "origin", "main"]);
		await requireGreenCi(git(["rev-parse", "HEAD"]), `the release commit`, 120_000);
	}

	if (tagNeeded) {
		run("git", ["tag", "-a", version, "-m", version]);
		run("git", ["push", "origin", "main"]);
		// Already deployed from here (manual mode, or --local): the tag is a
		// record, not a trigger, and a CI watching tags must not deploy it again.
		if (mode === "manual") pushWithoutCi(version);
		else run("git", ["push", "origin", version]);
		console.log(`Tagged ${version}`);
	} else if (mode !== "manual") {
		run("git", ["push", "origin", "main"]);
	}

	const publish = () => publishGithubRelease(version, releasingTheStarter || appVersionFrom === "starter");
	if (releaseOnly) {
		publish();
		return console.log(`Done: ${version} (release-only; nothing deployed)`);
	}

	if (mode !== "manual") {
		// Promote by fast-forward: the deployment branch only ever holds commits
		// that already passed through main.
		// The push is the trigger: Workers Builds builds every push to its
		// branch (it has no switch for that), and the pipeline refuses a commit
		// without its release tag, which was pushed above.
		// CI never sees .env.production: what the build and the Worker read from
		// it lives on Cloudflare, and this machine is where it changes. Synced
		// before the push, so the build that push starts reads the new values.
		// Each sync sends only what changed since the last one.
		run("npx", ["tsx", "bin/sync-build-vars.ts", ENV]);
		run("npx", ["tsx", "bin/sync-secrets.ts", ENV]);
		const pushedAt = new Date();
		run("git", ["push", "origin", `main:${cfg.branch}`]);
		const { token, accountId } = cloudflareCredentials();
		if (mode === "workers-builds" && token && accountId) {
			const started = await ensureBuildStarted({ token, accountId, workerName: resolveWorkerName("wrangler.toml", ENV), branch: cfg.branch, pushedAt }).catch(
				() => ({ how: "unknown", buildId: null }) as const,
			);
			if (started.how !== "unknown") console.log(`✓ Workers Builds is building ${version} (${started.how === "push" ? "started by the push" : "started through the API"})`);
			// The release is over when the build is: after the deploy it migrates and closes the maintenance window.
			if (started.buildId) {
				const { outcome, tail } = await followBuild({ token, accountId, buildId: started.buildId }).catch((error: unknown) => {
					console.log(`  Could not follow the build (${error instanceof Error ? error.message : String(error)}); watching the app instead.`);
					return { outcome: "unknown", tail: [] as string[] };
				});
				if (outcome !== "success" && outcome !== "unknown") {
					if (tail.length) console.error(`\nLast lines of the build log:\n${tail.map((l) => `  ${l}`).join("\n")}\n`);
					die(
						`The Workers Builds build of ${version} ended with "${outcome}" (full log: dashboard → Workers → ${resolveWorkerName("wrangler.toml", ENV)} → Deployments). The tag stays: fix, then release again.`,
					);
				}
				if (outcome === "success") console.log("✓ Workers Builds build finished");
			}
		}
		await waitForRelease(version);
	}
	publish();

	if (args.includes("--with-website")) await deployWebsite("production", { yes, dryRun });

	console.log(`Done: ${version}`);
}

main().catch((error: unknown) => {
	console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
