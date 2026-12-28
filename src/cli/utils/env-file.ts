/**
 * The one reader of `.env.<env>` files, for the CLI and every script in bin/.
 * There were three, which disagreed: a key could be set for one and missing
 * for another. Rules, as in dotenv: the last of repeated keys wins (so a value
 * appended below the template's empty line counts), `export` and spaces around
 * `=` are allowed, quotes are removed, and ` #` starts a comment outside them.
 */
import { existsSync, readFileSync } from "node:fs";

export function parseEnv(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
		if (!m) continue;
		const raw = m[2].trim();
		const quoted = /^"((?:\\"|[^"])*)"\s*(?:#.*)?$/.exec(raw) ?? /^'((?:\\'|[^'])*)'\s*(?:#.*)?$/.exec(raw);
		out[m[1]] = quoted ? quoted[1].replace(raw[0] === '"' ? /\\"/g : /\\'/g, raw[0]) : raw.replace(/(^|\s+)#.*$/, "");
	}
	return out;
}

export function parseEnvFile(filePath: string): Record<string, string> {
	return existsSync(filePath) ? parseEnv(readFileSync(filePath, "utf-8")) : {};
}
