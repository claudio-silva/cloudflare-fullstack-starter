import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import { detachAdvice, detachFromStarter, inheritedFromStarter } from "./lib/project-git";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type Answers = {
	projectName: string;
	appName: string;
	appDomain: string;
	previewDomain: string;
	emailFrom: string;
};

// Package-manager agnostic: show next-step commands for whichever PM ran init.
const packageManager = (process.env.npm_config_user_agent ?? "npm").split("/")[0];
const run = (script: string) => `${packageManager} run ${script}`;

const isInteractive = process.stdin.isTTY;

function parseArgs(): Partial<Answers> & { help?: boolean; website?: boolean; keepGit?: boolean } {
	const args = process.argv.slice(2);
	const result: Partial<Answers> & { help?: boolean; website?: boolean; keepGit?: boolean } = {};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--help" || arg === "-h") {
			result.help = true;
		} else if (arg === "--name" && args[i + 1]) {
			result.projectName = args[++i];
		} else if (arg === "--app-name" && args[i + 1]) {
			result.appName = args[++i];
		} else if (arg === "--app-domain" && args[i + 1]) {
			result.appDomain = args[++i];
		} else if (arg === "--preview-domain" && args[i + 1]) {
			result.previewDomain = args[++i];
		} else if (arg === "--email-from" && args[i + 1]) {
			result.emailFrom = args[++i];
		} else if (arg === "--website") {
			result.website = true;
		} else if (arg === "--keep-git") {
			result.keepGit = true;
		}
	}
	return result;
}

function printHelp() {
	console.log(`
Usage: bin/init [options]

Options:
  --name <slug>            Project name (used for package.json and D1 database)
  --app-name <name>        App display name (UI, emails, titles)
  --app-domain <url>       Production app URL (e.g., https://app.myapp.com), or "none"
  --preview-domain <url>   Preview app URL (e.g., https://preview.myapp.com), or "none"
  --email-from <address>   Sender email address (defaults to noreply@<app-domain root>)
  --website                Also add the product website (apex domain, app on app.<domain>;
                           with no domain, each on its workers.dev address)
  --keep-git               Keep the starter's origin remote and release tags (a clone inherits them)
  -h, --help               Show this help

Interactive mode:
  Run without arguments to be prompted for each value.

Non-interactive (for CI/agents):
  Provide all required values via flags:
    bin/init --name myapp --app-domain https://app.myapp.com --preview-domain https://preview.myapp.com
`);
}

async function prompt(question: string, defaultValue: string): Promise<string> {
	if (!isInteractive) {
		return defaultValue;
	}
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	return new Promise((resolve) => {
		rl.question(`${question} [${defaultValue}]: `, (answer) => {
			rl.close();
			resolve(answer.trim() || defaultValue);
		});
	});
}

function readJSON(filePath: string) {
	return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJSON(filePath: string, data: unknown) {
	fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function getHostname(value: string): string {
	try {
		return new URL(value).hostname;
	} catch {
		return value.replace(/^https?:\/\//, "").split("/")[0];
	}
}

function deriveEmailDomain(appDomain: string): string {
	const hostname = getHostname(appDomain).toLowerCase();
	const parts = hostname.split(".").filter(Boolean);
	if (parts.length > 2 && ["app", "preview", "staging", "dev"].includes(parts[0])) {
		return parts.slice(1).join(".");
	}
	return hostname;
}

const NO_DOMAIN = "none";

/** "none" keeps the template's example.com URL, which the first deploy replaces with the workers.dev one. */
function urlOrPlaceholder(answer: string, placeholder: string): string {
	return answer.trim().toLowerCase() === NO_DOMAIN ? placeholder : answer;
}

function deriveSenderEmail(appDomain: string): string {
	// Nobody can send from Cloudflare's own workers.dev.
	if (/\.workers\.dev$/i.test(getHostname(appDomain))) return "noreply@example.com";
	const domain = deriveEmailDomain(appDomain);
	return domain ? `noreply@${domain}` : "noreply@example.com";
}

function readWorkerSlugFromWrangler(content: string): string {
	return content.match(/^name\s*=\s*"([^"]+)"/m)?.[1] ?? "";
}

function setD1DatabaseNameAfterHeader(content: string, sectionHeader: string, databaseName: string): string {
	const start = content.indexOf(sectionHeader);
	if (start === -1) return content;
	const fromHeader = content.slice(start);
	const dm = fromHeader.match(/database_name\s*=\s*"[^"]+"/);
	if (!dm || dm.index === undefined) return content;
	const absStart = start + dm.index;
	const absEnd = absStart + dm[0].length;
	return content.slice(0, absStart) + `database_name = "${databaseName}"` + content.slice(absEnd);
}

function replaceProductionWorkerSuffix(content: string, oldSlug: string, newSlug: string): string {
	if (!oldSlug || oldSlug === newSlug) return content;
	return content.replaceAll(`"${oldSlug}-production"`, `"${newSlug}-production"`);
}

function updateWranglerToml(filePath: string, projectName: string, emailFrom: string) {
	let content = fs.readFileSync(filePath, "utf8");
	const previousSlug = readWorkerSlugFromWrangler(content);

	content = content.replace(/^name\s*=\s*"[^"]+"/m, `name = "${projectName}"`);
	content = setD1DatabaseNameAfterHeader(content, "[[d1_databases]]", projectName);
	content = setD1DatabaseNameAfterHeader(content, "[[env.preview.d1_databases]]", `${projectName}-preview`);
	content = setD1DatabaseNameAfterHeader(content, "[[env.production.d1_databases]]", projectName);
	content = replaceProductionWorkerSuffix(content, previousSlug, projectName);
	content = content.replace(/allowed_sender_addresses\s*=\s*\[[^\]]*\]/g, `allowed_sender_addresses = ["${emailFrom}"]`);
	fs.writeFileSync(filePath, content, "utf8");
}

function updateEnvFiles(root: string, answers: Answers) {
	const replaceMap: Record<string, string> = {
		"https://app.example.com": answers.appDomain,
		"https://preview.example.com": answers.previewDomain,
	};

	const envPairs: Array<{ template: string; target: string }> = [
		{ template: path.join(root, ".env.example"), target: path.join(root, ".env.local") },
		{ template: path.join(root, "env", "local.env.template"), target: path.join(root, ".env.local") },
		{ template: path.join(root, "env", "preview.env.template"), target: path.join(root, ".env.preview") },
		{ template: path.join(root, "env", "production.env.template"), target: path.join(root, ".env.production") },
	];

	envPairs.forEach(({ template, target }) => {
		if (!fs.existsSync(template)) return;
		const sourceContent = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : fs.readFileSync(template, "utf8");

		let content = sourceContent;
		Object.entries(replaceMap).forEach(([from, to]) => {
			content = content.replace(new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), to);
		});

		if (!fs.existsSync(target)) {
			fs.copyFileSync(template, target);
		}
		fs.writeFileSync(target, content, "utf8");
	});
}

function readConfigAppName(configPath: string) {
	const content = fs.readFileSync(configPath, "utf8");
	const match = content.match(/appName:\s*"([^"]+)"/);
	return match?.[1] ?? "My App";
}

function updateConfig(configPath: string, answers: Answers) {
	const { appName, emailFrom, appDomain, previewDomain } = answers;
	const values = { preview: previewDomain, production: appDomain, appName, fromAddress: emailFrom };
	let updated = fs.readFileSync(configPath, "utf8");

	for (const [key, value] of Object.entries(values)) {
		const setting = new RegExp(`\\b${key}:\\s*"[^"]*"`);
		// A missing setting is the error. A value that is already right is not:
		// the placeholder answers leave the file as it was.
		if (!setting.test(updated)) {
			throw new Error(`Could not update config: no \`${key}\` in ${configPath}`);
		}
		updated = updated.replace(setting, () => `${key}: "${value}"`);
	}

	fs.writeFileSync(configPath, updated, "utf8");
}

function updatePackageJsonScripts(pkgPath: string, projectName: string) {
	const pkg = readJSON(pkgPath);
	pkg.name = projectName;
	writeJSON(pkgPath, pkg);
}

/**
 * Offer the product website (docs/WEBSITE.md), then hand over to its own
 * setup, which is where every decision about it lives.
 */
async function maybeAddWebsite(asked: boolean | undefined, appDomain: string): Promise<void> {
	// With no domain yet, the site and the app each keep their free workers.dev address.
	const noDomain = /(^|[./])example\.com\b|workers\.dev\b/.test(appDomain);
	const question = noDomain
		? "\nAdd a product website, on its own workers.dev address beside the app's? (y/N)"
		: "\nAdd a product website on the apex domain, with the app on app.<domain>? (y/N)";
	const wanted = asked ?? (isInteractive && (await prompt(question, "N")).trim().toLowerCase().startsWith("y"));
	if (!wanted) return;
	console.log("");
	const where = noDomain ? ["--workers-dev"] : ["--domain", appDomain];
	execFileSync("npx", ["tsx", path.join(__dirname, "setup-website.ts"), "--yes", ...where], { stdio: "inherit" });
}

/**
 * Forget the starter's `origin` and its release tags. The project's own
 * repository is added later (`git remote add origin <url>`), and its first
 * release then starts from its own version rather than from the starter's.
 */
function detachStarterGit(pkgPath: string, keep: boolean): void {
	const pkg = readJSON(pkgPath) as { version?: string; starter?: { repo?: string; version?: string } };
	const starter = { repo: pkg.starter?.repo ?? "", version: pkg.starter?.version ?? "" };
	if (!starter.repo) return;

	const inherited = inheritedFromStarter(starter, pkg.version ?? "");
	if (!inherited.origin && inherited.tags.length === 0) return;

	if (keep) {
		console.log("  ! kept the starter's git remote and tags (--keep-git):");
		for (const line of detachAdvice(inherited)) console.log(`    ${line}`);
		return;
	}
	detachFromStarter(inherited);
	if (inherited.origin) console.log(`  ✓ removed the starter's \`origin\` remote (${inherited.origin})`);
	if (inherited.tags.length) console.log(`  ✓ removed ${inherited.tags.length} release tag(s) of the starter`);
}

async function main() {
	const cliArgs = parseArgs();

	if (cliArgs.help) {
		printHelp();
		process.exit(0);
	}

	// The project this script belongs to — and the one the caller is standing
	// in must be the same. They differ only when the script was reached from
	// somewhere else (`tsx /elsewhere/bin/init.ts`, a globally installed copy),
	// and then every edit below would land in that other project.
	const root = path.resolve(__dirname, "..");
	if (path.resolve(process.cwd()) !== root) {
		console.error(`init: run it from the project root.\n  this script belongs to ${root}\n  but it was run in       ${process.cwd()}`);
		process.exit(1);
	}
	const pkgPath = path.join(root, "package.json");
	const wranglerPath = path.join(root, "wrangler.toml");
	const configPath = path.join(root, "src", "config.ts");

	const pkg = readJSON(pkgPath);
	const currentName = pkg.name || "starter";
	const currentAppName = readConfigAppName(configPath);

	// Get values from args or prompt
	const projectName = cliArgs.projectName || (await prompt("Project name (slug, used for package and DB)", currentName));
	const appName = cliArgs.appName || (await prompt("App display name (UI titles, emails)", currentAppName));
	if (isInteractive && !(cliArgs.appDomain && cliArgs.previewDomain)) {
		console.log(`\nNo domain yet? Answer "${NO_DOMAIN}": the first deploy uses a free workers.dev address, and setup:domain changes it later.`);
	}
	const appDomain = urlOrPlaceholder(cliArgs.appDomain || (await prompt("Production app base URL", NO_DOMAIN)), "https://app.example.com");
	const previewDomain = urlOrPlaceholder(cliArgs.previewDomain || (await prompt("Preview app base URL", NO_DOMAIN)), "https://preview.example.com");
	const defaultEmailFrom = deriveSenderEmail(appDomain);
	const emailFrom = cliArgs.emailFrom || (await prompt("Email sender address", defaultEmailFrom));

	const answers: Answers = { projectName, appName, appDomain, previewDomain, emailFrom };

	console.log("\n📝 Updating project files...");

	// Update package.json name and scripts
	updatePackageJsonScripts(pkgPath, projectName);
	console.log("  ✓ package.json");

	// Update wrangler.toml
	updateWranglerToml(wranglerPath, projectName, emailFrom);
	console.log("  ✓ wrangler.toml");

	// Update shared config (UI + emails)
	updateConfig(configPath, answers);
	console.log("  ✓ src/config.ts");

	// Create/update env files from templates without mutating templates
	updateEnvFiles(root, answers);
	console.log("  ✓ env files");

	// Cut the ties a `git clone` of the template leaves behind, before they can
	// do damage: a release pushed to the starter's repository, or numbered from
	// the starter's tags. "Use this template" leaves none of this.
	detachStarterGit(pkgPath, Boolean(cliArgs.keepGit));

	// Starter-distribution files (agent skill + plugin manifests, and the mark
	// the starter's own demo shows instead of the app's logo) are not part of a project.
	for (const dir of ["skills", ".claude-plugin", "src/react-app/assets/demo-brand"]) {
		const target = path.join(root, dir);
		if (fs.existsSync(target)) {
			fs.rmSync(target, { recursive: true, force: true });
			console.log(`  ✓ removed ${dir}/ (starter distribution files)`);
		}
	}

	// The product website is optional and off by default: most projects are
	// just the app. Asked last, because it builds on the domains above.
	await maybeAddWebsite(cliArgs.website, appDomain);

	console.log("\n✅ Init complete!");
	console.log("\nNext steps:");
	console.log("  1. Create your repository and point git at it: git remote add origin <your repository>");
	console.log("  2. Local migrations run automatically on the first request of the dev server");
	console.log("  3. To manage users from the terminal, set CLI_API_KEY in .env.local");
	console.log(`  4. Start dev server: ${run("dev")}`);
	console.log(`  5. Try it online, no domain needed: npx wrangler login, then ${run("deploy:preview")}`);
	console.log("\nOptional:");
	console.log("  • Set AUTH_EMAILS_LOCAL_ENABLED=true in .env.local to test auth emails locally");
	console.log("  • Onboard your sending domain in Cloudflare Email Service (see docs/EMAIL.md)");
	console.log(`  • Serve an environment on your domain, once it is deployed: ${run("setup:domain")} -- <hostname>`);
	console.log(`  • Create a user: ${run("auth")} create-user -u admin@example.com -p password`);
	console.log(`  • Seed data: add an idempotent seed in src/worker/db/seeds/ and run: ${run("db:seed")} -- --env local --file <name>`);
}

main().catch((err) => {
	console.error("Init failed:", err);
	process.exit(1);
});
