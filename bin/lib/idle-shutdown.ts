/**
 * Stops the dev server when nobody has used it for a while, so that servers left running (an agent's, a worktree's)
 * do not hold memory for days: the Vite process and its Workers runtime together take several hundred MB, and
 * workerd keeps growing with use. Start the server again when you need it.
 *
 *   DEV_IDLE_SHUTDOWN_HOURS   hours without a request before the server stops (default 2; decimals allowed); 0 never.
 *
 * Any HTTP request to the dev server counts as use: a page, a module, an API call. An open tab that polls the API keeps
 * the server up; a tab that makes no requests does not.
 */
import type { Plugin } from "vite";

const DEFAULT_HOURS = 2;
const CHECK_EVERY_MS = 60_000;

export function idleShutdown(env: NodeJS.ProcessEnv = process.env): Plugin {
	const asked = env.DEV_IDLE_SHUTDOWN_HOURS;
	const hours = asked === undefined || asked === "" ? DEFAULT_HOURS : Number(asked);
	return {
		name: "project:idle-shutdown",
		apply: "serve",
		configureServer(server) {
			if (!Number.isFinite(hours) || hours <= 0) return;
			const idleMs = hours * 3_600_000;
			const use = new LastUse();
			server.middlewares.use((_req, _res, next) => {
				use.touch();
				next();
			});
			const timer = setInterval(
				() => {
					if (use.idleFor() < idleMs) return;
					clearInterval(timer);
					server.config.logger.info(`[idle-shutdown] no request for ${hours} h: stopping the dev server (DEV_IDLE_SHUTDOWN_HOURS).`, { timestamp: true });
					void server.close().finally(() => process.exit(0));
				},
				Math.min(CHECK_EVERY_MS, idleMs),
			);
			timer.unref();
			server.httpServer?.on("close", () => clearInterval(timer));
		},
	};
}

/** When the server was last asked for something. */
class LastUse {
	private at = Date.now();
	touch(): void {
		this.at = Date.now();
	}
	idleFor(): number {
		return Date.now() - this.at;
	}
}
