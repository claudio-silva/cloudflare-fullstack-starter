/**
 * Who may call `/api/cli/*`. CLI_API_KEY opens all of it. DEPLOY_KEY, which
 * each deploy that needs one creates for itself (bin/lib/deploy-key.ts), opens
 * only what a deploy uses: migrations, the backup taken before them and the
 * failure report. Neither set: closed.
 */
const DEPLOY_ROUTES = [/^\/api\/cli\/migrate$/, /^\/api\/cli\/migrations(\/|$)/, /^\/api\/cli\/backup\//, /^\/api\/cli\/deploy-report$/];

const safeEqual = (a: string, b: string): boolean => {
	if (a.length !== b.length) return false;
	let result = 0;
	for (let i = 0; i < a.length; i += 1) {
		result |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return result === 0;
};

export function checkCliKey(env: { CLI_API_KEY?: string; DEPLOY_KEY?: string }, path: string, presented: string): "ok" | "refused" | "unconfigured" {
	const accepted = [env.CLI_API_KEY, DEPLOY_ROUTES.some((r) => r.test(path)) ? env.DEPLOY_KEY : undefined].filter((k): k is string => !!k);
	if (accepted.length === 0) return "unconfigured";
	return presented && accepted.some((key) => safeEqual(presented, key)) ? "ok" : "refused";
}
