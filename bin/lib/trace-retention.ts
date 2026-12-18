/**
 * Keeps the local request-trace log from growing without limit.
 *
 * When tracing is on (`X_LOCAL_OBSERVABILITY=true`, see vite.config.ts), the Cloudflare plugin records every request in
 * a SQLite file under `.wrangler/state/v3/observability`, and never deletes anything. Called as the dev server starts,
 * this deletes the traces older than the retention period and compacts the file, so the disk space is given back.
 *
 * It runs at most once per period: if the last trim was less than one period ago it does nothing, so starting the
 * server stays fast and between one and two periods of traces are kept. The period is `LOCAL_TRACE_RETENTION_HOURS`
 * (default 24); `0` turns trimming off.
 *
 * The file's layout belongs to Cloudflare's tools and may change: a file without the expected tables is left alone.
 * Any failure (the file in use by another dev server, say) is reported and skipped; it is retried on the next start.
 */
import fs from "node:fs";
import path from "node:path";

const DEFAULT_HOURS = 24;
const STAMP = ".wrangler/last-trace-trim";
const STORE = ".wrangler/state/v3/observability";

/** Each table of the trace store and the column holding when a row was written (`datetime('now')`, UTC). */
const TABLES = { spans: "created_at", logs: "created_at" } as const;

export function trimLocalTraces(root: string, env: NodeJS.ProcessEnv = process.env): void {
	const hours = Number(env.LOCAL_TRACE_RETENTION_HOURS ?? DEFAULT_HOURS);
	if (!Number.isFinite(hours) || hours <= 0) return;
	const store = path.join(root, STORE);
	if (!fs.existsSync(store)) return;
	const stamp = path.join(root, STAMP);
	const lastTrim = fs.existsSync(stamp) ? fs.statSync(stamp).mtimeMs : 0;
	if (Date.now() - lastTrim < hours * 3_600_000) return;

	let ok = true;
	for (const file of traceFiles(store)) {
		try {
			trimFile(file, hours);
		} catch (error) {
			ok = false;
			console.warn(`[trace-retention] ${path.relative(root, file)} left as is: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (ok) fs.writeFileSync(stamp, `${new Date().toISOString()}\n`);
}

function traceFiles(store: string): string[] {
	return fs
		.readdirSync(store, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap((dir) =>
			fs
				.readdirSync(path.join(store, dir.name))
				.filter((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite")
				.map((name) => path.join(store, dir.name, name)),
		);
}

function trimFile(file: string, hours: number): void {
	// Loaded only when there is something to trim: node:sqlite prints an experimental warning on load.
	const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
	const db = new DatabaseSync(file);
	try {
		db.exec("PRAGMA busy_timeout = 3000");
		for (const [table, column] of Object.entries(TABLES)) {
			const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map((row) => row.name);
			if (!columns.includes(column)) return; // not the layout this was written for: leave the file alone
		}
		const before = fs.statSync(file).size;
		const cutoff = `-${hours} hours`;
		let deleted = 0;
		for (const [table, column] of Object.entries(TABLES)) {
			deleted += Number(db.prepare(`DELETE FROM ${table} WHERE ${column} < datetime('now', ?)`).run(cutoff).changes);
		}
		if (deleted === 0) return;
		db.exec("VACUUM");
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		const after = fs.statSync(file).size;
		console.log(`[trace-retention] deleted ${deleted} trace rows older than ${hours} h: ${mb(before)} → ${mb(after)}`);
	} finally {
		db.close();
	}
}

const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;
