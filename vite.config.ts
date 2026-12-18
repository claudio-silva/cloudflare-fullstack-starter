import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare, type WorkerConfig } from "@cloudflare/vite-plugin";
import path from "path";
import fs from "node:fs";
import { parse as parseToml } from "smol-toml";
import { resolveBuildInfo } from "./bin/lib/build-info.ts";
import { trimLocalTraces } from "./bin/lib/trace-retention.ts";
import { idleShutdown } from "./bin/lib/idle-shutdown.ts";

type AnyRecord = Record<string, unknown>;

/**
 * Keys that `wrangler` does NOT inherit from the top level into `[env.*]`.
 * Leaving one of these defined only at the top level is almost always a bug:
 * the deploy silently uses the top-level value (for example `database_id =
 * "local"`) for every environment. We warn rather than fail, because a few
 * projects legitimately share one binding across environments.
 */
const NON_INHERITABLE_KEYS = [
	"vars",
	"d1_databases",
	"kv_namespaces",
	"r2_buckets",
	"durable_objects",
	"queues",
	"send_email",
	"services",
	"hyperdrive",
	"vectorize",
	"ai",
	"workflows",
	"browser",
	"analytics_engine_datasets",
	"mtls_certificates",
	"pipelines",
	"version_metadata",
] as const;

/**
 * Build a config customizer that applies `[env.<name>]` from wrangler.toml on
 * top of the flat config the Cloudflare plugin generates.
 *
 * Background: @cloudflare/vite-plugin writes `dist/<name>/wrangler.json` as a
 * FLAT file with no `[env.*]` sections, so `wrangler deploy --env production`
 * has nothing to act on and the deploy would use the top-level config. The fix
 * is to bake the per-environment values into the generated file at build time.
 *
 * This merge is generic on purpose: every key under `[env.<name>]` is copied
 * across, whatever it is. Earlier revisions hand-parsed one key at a time,
 * which meant any binding nobody had thought of was dropped from the deploy
 * without a word — that is how the cron-trigger gap was found. Adding a new
 * binding to wrangler.toml now needs no change here.
 */
function createEnvCustomizer(tomlPath: string, env: "preview" | "production") {
	const root = parseToml(fs.readFileSync(tomlPath, "utf-8")) as AnyRecord;
	const envs = (root.env ?? {}) as AnyRecord;
	const block = (envs[env] ?? {}) as AnyRecord;
	const baseName = typeof root.name === "string" ? root.name : "app";

	for (const key of NON_INHERITABLE_KEYS) {
		if (key in root && !(key in block)) {
			console.warn(
				`[wrangler-env] "${key}" is set at the top level of wrangler.toml but not under [env.${env}]. ` +
					`The ${env} deploy will use the top-level value — confirm that is intended.`,
			);
		}
	}

	// Mutating form (returns void) so array fields such as d1_databases are
	// replaced wholesale instead of appended to.
	return (cfg: WorkerConfig): void => {
		const target = cfg as unknown as AnyRecord;
		target.name = typeof block.name === "string" ? block.name : `${baseName}-${env}`;
		for (const [key, value] of Object.entries(block)) {
			if (key === "name") continue;
			target[key] = value;
		}

		// The real database id from the build environment, when wrangler.toml
		// holds a placeholder: a template must not commit its own ids, or every
		// project created from it would point at the template's database. Set
		// `D1_DATABASE_ID` as a build variable (Workers Builds) or in the shell.
		const databaseId = process.env.D1_DATABASE_ID;
		const databases = target.d1_databases as Array<AnyRecord> | undefined;
		const db = databases?.find((d) => d.binding === "DB");
		if (databaseId && db) {
			target.d1_databases = databases!.map((d) => (d === db ? { ...d, database_id: databaseId } : d));
		}
	};
}

// Local request tracing is off unless asked for: the Cloudflare plugin records every request in
// `.wrangler/state/v3/observability` with no size limit, and a dev server left running can fill the disk.
// For one debugging session: `X_LOCAL_OBSERVABILITY=true npm run dev`, then stop the server and delete that folder.
process.env.X_LOCAL_OBSERVABILITY ??= "false";

export default defineConfig(({ mode, command }) => {
	// Deletes request traces older than LOCAL_TRACE_RETENTION_HOURS (default 24) as the dev server starts.
	if (command === "serve") trimLocalTraces(import.meta.dirname);
	const buildInfo = resolveBuildInfo(import.meta.dirname, mode);
	const tomlPath = path.resolve(import.meta.dirname, "wrangler.toml");
	const configCustomizer =
		mode === "preview" || mode === "production" ? createEnvCustomizer(tomlPath, mode) : undefined;

	return {
		plugins: [
			react(),
			idleShutdown(), // stops a dev server left unused (DEV_IDLE_SHUTDOWN_HOURS, default 2)
			cloudflare({
				remoteBindings: false,
				...(configCustomizer ? { config: configCustomizer } : {}),
			}),
		],
		resolve: {
			alias: {
				"@": path.resolve(import.meta.dirname, "./src/react-app"),
			},
		},
		// Release version (package.json) and commit, read by src/shared/app-version.ts.
		define: {
			__APP_VERSION__: JSON.stringify(buildInfo.version),
			__APP_COMMIT__: JSON.stringify(buildInfo.commit),
		},
		// Avoid ELOOP when `.claude/AGENTS.md` is a broken self-symlink (Cursor/Claude hook).
		server: {
			watch: {
				ignored: [path.resolve(import.meta.dirname, ".claude")],
			},
			// HTTPS with a self-signed certificate for testing on phones over Tailscale
			// (`npm run dev:tailnet -- --self-signed`, docs/PHONE_TESTING.md).
			...(process.env.DEV_HTTPS_KEY && process.env.DEV_HTTPS_CERT
				? {
						https: {
							key: fs.readFileSync(process.env.DEV_HTTPS_KEY),
							cert: fs.readFileSync(process.env.DEV_HTTPS_CERT),
						},
					}
				: {}),
			// Tailscale MagicDNS names (`npm run dev:tailnet`); IP addresses are always allowed.
			allowedHosts: [".ts.net"],
		},
	};
});
