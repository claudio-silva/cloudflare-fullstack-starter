/**
 * The deploy's own credential for the Worker's migration endpoints, so that
 * deploying never depends on CLI_API_KEY (which is for managing users and data
 * from the terminal). A new random DEPLOY_KEY is put on the Worker by whoever
 * can deploy it, used for that run and written nowhere else; the Worker accepts it
 * only on the paths a deploy needs (src/worker/lib/cli-key.ts).
 */
import { spawnSync } from "node:child_process";
import { CliKeyError } from "../../src/cli/utils/db";
import { randomSecret } from "./setup-ci";

/** Create this run's key. The scripts this process starts inherit it, and the CLI client prefers it. */
export function createDeployKey(): string {
	return (process.env.DEPLOY_KEY = randomSecret());
}

/** Put this run's key on a Worker that already exists. */
export function putDeployKey(workerName: string): void {
	const key = createDeployKey();
	const result = spawnSync("npx", ["wrangler", "secret", "put", "DEPLOY_KEY", "--name", workerName], { input: key, encoding: "utf-8" });
	if (result.status !== 0) {
		throw new Error(`could not give the Worker ${workerName} a deploy key:\n${(result.stderr || result.stdout || result.error?.message || "").trim()}`);
	}
}

/**
 * Ask again until the Worker accepts the key: a new secret takes a few seconds
 * to reach every request. Null when it never does, which is what a Worker
 * running code older than DEPLOY_KEY answers. Other errors are thrown.
 */
export async function askWithDeployKey<T>(ask: () => Promise<T>, { attempts = 10, delayMs = 3_000 } = {}): Promise<T | null> {
	for (let i = 0; i < attempts; i++) {
		if (i > 0) await new Promise((done) => setTimeout(done, delayMs));
		try {
			return await ask();
		} catch (error) {
			if (!(error instanceof CliKeyError)) throw error;
		}
	}
	return null;
}
