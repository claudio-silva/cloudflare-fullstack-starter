/**
 * Everything a deploy reads from `.env.<env>`, filled in where nobody has:
 * secrets generated, the template's example.com URLs replaced by the Worker's
 * free workers.dev address, the D1 database found or created. This is what
 * lets an environment be deployed with no domain. Shared by `setup:ci` and
 * the deploy pipeline (`prepareForDeploy`). A value someone set is kept.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { accountId as resolveAccountId, apiToken, cf } from "./cloudflare-api";
import { normalizeHostname } from "./custom-domain";
import { parseEnvFile, routeHostname } from "./deploy-config";
import { fillEnv, isPlaceholder, randomSecret, type SetupEnv } from "./setup-ci";
import { resolveWorkerName, workerExists } from "./worker";

type Report = { ok: (m: string) => void; note: (m: string) => void; change: (m: string) => void };

export const cliUrlKey = (env: SetupEnv) => `CLI_API_URL_${env.toUpperCase()}`;

function d1Database(env: SetupEnv): { name: string; id: string } | undefined {
	const toml = parseToml(readFileSync("wrangler.toml", "utf-8")) as { env?: Record<string, { d1_databases?: { binding: string; database_name: string; database_id: string }[] }> };
	const db = toml.env?.[env]?.d1_databases?.find((d) => d.binding === "DB");
	return db && { name: db.database_name, id: db.database_id };
}

export type PrepareOptions = {
	token: string;
	accountId: string;
	env: SetupEnv;
	workerName: string;
	/**
	 * A domain of the user's that is not attached yet: it cannot serve the first
	 * deploy, which migrates through the app's URL, so workers.dev replaces it.
	 */
	pendingDomain?: string;
	/** The hostname the deploy itself attaches (a route in wrangler.toml), used instead of workers.dev. */
	routeHost?: string;
	/** The Worker is live, with secrets of its own: generate none. */
	keepSecrets?: boolean;
	/** Values set outside the file (the shell), which count as set. */
	overrides?: Record<string, string | undefined>;
	dryRun: boolean;
	report: Report;
};

/** Fill `.env.<env>`. Throws when the account has no workers.dev subdomain and one is needed. */
export async function prepareEnvFile(o: PrepareOptions): Promise<void> {
	const { env, dryRun, report } = o;
	const file = `.env.${env}`;
	const template = `env/${env}.env.template`;
	if (!existsSync(file)) {
		report.change(`create ${file} from ${template}`);
		if (!dryRun) copyFileSync(template, file);
	}
	const current: Record<string, string | undefined> = { ...parseEnvFile(file), ...o.overrides };
	const secretsAndIds: Record<string, string> = {};
	const urls: Record<string, string> = {};

	for (const key of o.keepSecrets ? [] : ["BETTER_AUTH_SECRET", "CLI_API_KEY"]) {
		if (isPlaceholder(current[key])) secretsAndIds[key] = randomSecret();
	}

	const urlKeys = ["APP_BASE_URL", cliUrlKey(env)].filter((key) => o.pendingDomain || isPlaceholder(current[key]));
	if (urlKeys.length) {
		let host = o.pendingDomain ? "" : (o.routeHost ?? "");
		if (!host) {
			const { subdomain } = await cf<{ subdomain: string }>(o.token, "GET", `/accounts/${o.accountId}/workers/subdomain`).catch(() => ({ subdomain: "" }));
			if (!subdomain) {
				throw new Error(
					`could not read a workers.dev subdomain for this account. If it has none yet, open Workers & Pages in the dashboard once to pick one; or set APP_BASE_URL and ${cliUrlKey(env)} in ${file} yourself.`,
				);
			}
			host = `${o.workerName}.${subdomain}.workers.dev`;
		}
		for (const key of urlKeys) urls[key] = `https://${host}`;
	}

	const db = d1Database(env);
	if (db && isPlaceholder(db.id) && isPlaceholder(current.D1_DATABASE_ID)) {
		const found = await cf<{ uuid: string; name: string }[]>(o.token, "GET", `/accounts/${o.accountId}/d1/database?name=${encodeURIComponent(db.name)}`);
		const existing = found.find((d) => d.name === db.name);
		if (existing) {
			report.note(`D1 database ${db.name} exists (${existing.uuid})`);
			secretsAndIds.D1_DATABASE_ID = existing.uuid;
		} else {
			report.change(`create D1 database ${db.name}`);
			secretsAndIds.D1_DATABASE_ID = dryRun
				? "<new>"
				: (await cf<{ uuid: string }>(o.token, "POST", `/accounts/${o.accountId}/d1/database`, { name: db.name })).uuid;
		}
	}

	const keys = [...Object.keys(secretsAndIds), ...Object.keys(urls)];
	if (keys.length === 0) return report.ok(`${file} complete`);
	report.change(`set ${keys.join(", ")} in ${file}${o.pendingDomain ? ` (workers.dev until ${o.pendingDomain} is attached)` : ""}`);
	const url = Object.values(urls)[0];
	if (url) report.note(`the app's URL is ${url}`);
	if (!dryRun) {
		const filled = fillEnv(readFileSync(file, "utf-8"), secretsAndIds).content;
		writeFileSync(file, fillEnv(filled, urls, { overwrite: true }).content);
	}
}

/** What stops `.env.<env>` from being deployed as it is (CLI_API_KEY does not: only the CLI needs it). Pure: decides whether Cloudflare has to be asked anything. */
export function deployGaps(values: Record<string, string | undefined>, env: SetupEnv, o: { d1Id?: string; routeHost: string }) {
	const urls = [values.APP_BASE_URL, values[cliUrlKey(env)]];
	const missingUrl = urls.some(isPlaceholder);
	const missing =
		missingUrl ||
		isPlaceholder(values.BETTER_AUTH_SECRET) ||
		(o.d1Id !== undefined && isPlaceholder(o.d1Id) && isPlaceholder(values.D1_DATABASE_ID));
	// A domain that no route attaches: only the Worker's existence tells whether it can answer.
	const domains = o.routeHost ? [] : urls.flatMap((u) => (u && !isPlaceholder(u) ? (normalizeHostname(u) ?? []) : []));
	return { missing, missingUrl, domain: domains[0] as string | undefined };
}

/**
 * Before a deploy from this machine: make sure `.env.<env>` can carry it.
 * With everything set it asks Cloudflare nothing. Secrets and a database are
 * only created for a Worker that does not exist yet: one that is live has its
 * own, and new ones would sign everybody out or start from an empty database.
 */
export async function prepareForDeploy(env: SetupEnv, dryRun: boolean): Promise<void> {
	const file = `.env.${env}`;
	const overrides = Object.fromEntries([cliUrlKey(env), "D1_DATABASE_ID"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
	const values = { ...parseEnvFile(file), ...overrides };
	const route = routeHostname("wrangler.toml", env);
	const routeHost = route.includes("*") ? "" : route;
	const gaps = deployGaps(values, env, { d1Id: d1Database(env)?.id, routeHost: route });
	if (!gaps.missing && !gaps.domain) return;

	const workerName = resolveWorkerName("wrangler.toml", env);
	const exists = workerExists(workerName);
	if (exists === undefined) {
		if (!gaps.missing) return; // Everything is set; let the deploy itself say what is wrong.
		throw new Error(`${file} is incomplete, and Cloudflare could not be asked for the rest. Run \`npx wrangler login\` (or fill ${file} by hand), then deploy again.`);
	}
	if (exists) {
		if (!gaps.missingUrl) return;
		if (isPlaceholder(values.BETTER_AUTH_SECRET)) {
			throw new Error(`BETTER_AUTH_SECRET is not set in ${file}, but the Worker ${workerName} is already deployed. Copy the value it was deployed with.`);
		}
		const id = d1Database(env)?.id;
		if (id && isPlaceholder(id) && isPlaceholder(values.D1_DATABASE_ID)) {
			throw new Error(`the D1 database of ${env} is not set, but the Worker ${workerName} is already deployed. Put its id in ${file} as D1_DATABASE_ID.`);
		}
	}

	const token = apiToken();
	if (!token) throw new Error("no Cloudflare credentials: run `npx wrangler login`, or set CLOUDFLARE_API_TOKEN in .env.setup.local.");
	const accountId = await resolveAccountId(token);
	// The deploy that follows must land on the account prepared here.
	process.env.CLOUDFLARE_ACCOUNT_ID ||= accountId;

	console.log(`Preparing ${file}`);
	const pendingDomain = exists ? undefined : gaps.domain;
	await prepareEnvFile({
		token,
		accountId,
		env,
		workerName,
		pendingDomain,
		routeHost,
		keepSecrets: exists,
		overrides,
		dryRun,
		report: {
			ok: (m) => console.log(`  ✓ ${m}`),
			note: (m) => console.log(`  · ${m}`),
			change: (m) => console.log(`  ${dryRun ? "would" : "→"} ${m}`),
		},
	});
	if (pendingDomain) console.log(`  · afterwards, to use your domain: npm run setup:domain -- ${pendingDomain} --env ${env}`);
}
