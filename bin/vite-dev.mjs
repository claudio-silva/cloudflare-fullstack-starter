#!/usr/bin/env node
/**
 * Starts Vite's dev server (`npm run dev`) with a ceiling on Node's JavaScript heap, so that a dev server left running
 * cannot grow without limit. A ceiling only: V8 collects harder as it nears it, and the server stops with an
 * out-of-memory error if it really needs more, so raise it then.
 *
 *   DEV_HEAP_MB   the ceiling in MB (default 512; a dev server normally uses 100 to 200); 0 leaves Node's default.
 *
 * Plain Node rather than `NODE_OPTIONS=... vite` in package.json: inline variables do not work in npm scripts on Windows.
 * Where the platform allows it, this process becomes Vite (execve) rather than staying around as its parent.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const DEFAULT_HEAP_MB = 512;

const asked = process.env.DEV_HEAP_MB;
const heapMb = asked === undefined || asked === "" ? DEFAULT_HEAP_MB : Number(asked);
if (!Number.isFinite(heapMb) || heapMb < 0) {
	console.error(`vite-dev: DEV_HEAP_MB must be a number of MB, or 0 for Node's default (got "${asked}")`);
	process.exit(2);
}

const require = createRequire(import.meta.url);
const vitePackage = require.resolve("vite/package.json", { paths: [process.cwd()] });
const viteBin = path.join(path.dirname(vitePackage), require(vitePackage).bin.vite);
const args = [...(heapMb > 0 ? [`--max-old-space-size=${heapMb}`] : []), viteBin, ...process.argv.slice(2)];

if (typeof process.execve === "function" && process.platform !== "win32") {
	process.removeAllListeners("warning"); // execve is still flagged experimental; its notice would only add noise
	process.execve(process.execPath, [process.execPath, ...args], process.env);
} else {
	const child = spawn(process.execPath, args, { stdio: "inherit" });
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
	child.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 1)));
}
