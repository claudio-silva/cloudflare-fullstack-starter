import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_DISABLED_PATH, expelToAccountDisabledPage, withAccountDisabledGuard } from "../src/react-app/lib/auth/account-disabled";
import { isUnloadGuardSuspended, resumeUnloadGuards } from "../src/react-app/lib/auth/held-requests";
import { createSessionEnded, getSessionEnded, withSessionEndedGuard } from "../src/react-app/lib/auth/session-ended";
import { accountDeletedBody, accountDisabledBody, accountEndedPath } from "../src/shared/account-status";

/**
 * A 403 account_disabled under /api/ sends the tab to the public page
 * (src/react-app/lib/auth/account-disabled.ts). What has to hold: the caller
 * never sees the response (no toast flash while navigating), other 403s are
 * untouched, and the page itself never loops.
 */

const ORIGIN = "http://app.test";
const disabled = () => Response.json(accountDisabledBody(), { status: 403 });
const deleted = () => Response.json(accountDeletedBody(), { status: 403 });
const never = (p: Promise<unknown>) => Promise.race([p.then(() => "settled"), new Promise((r) => setTimeout(() => r("pending"), 50))]);

afterEach(() => {
	vi.unstubAllGlobals();
	resumeUnloadGuards();
	getSessionEnded().resume();
});

describe("withAccountDisabledGuard", () => {
	it("a 403 with the body calls onDisabled once and never settles the caller", async () => {
		const onDisabled = vi.fn();
		const f = withAccountDisabledGuard(async () => disabled(), onDisabled, ORIGIN);
		expect(await never(f("/api/profile"))).toBe("pending");
		expect(onDisabled).toHaveBeenCalledTimes(1);
		expect(onDisabled).toHaveBeenCalledWith(0);
	});

	it("a 403 account_deleted calls onEnded with the removed type (1) and never settles the caller", async () => {
		const onEnded = vi.fn();
		const f = withAccountDisabledGuard(async () => deleted(), onEnded, ORIGIN);
		expect(await never(f("/api/profile"))).toBe("pending");
		expect(onEnded).toHaveBeenCalledTimes(1);
		expect(onEnded).toHaveBeenCalledWith(1);
	});

	it("on /account-disabled a deleted answer is returned too (no loop)", async () => {
		vi.stubGlobal("location", { pathname: ACCOUNT_DISABLED_PATH, replace: vi.fn() });
		const onEnded = vi.fn();
		const f = withAccountDisabledGuard(async () => deleted(), onEnded, ORIGIN);
		expect((await f("/api/auth/sign-out", { method: "POST" })).status).toBe(403);
		expect(onEnded).not.toHaveBeenCalled();
	});

	it("Better Auth's call (absolute same-origin URL) is covered too", async () => {
		const onDisabled = vi.fn();
		const f = withAccountDisabledGuard(async () => disabled(), onDisabled, ORIGIN);
		expect(await never(f(new Request(`${ORIGIN}/api/auth/get-session`)))).toBe("pending");
		expect(onDisabled).toHaveBeenCalledTimes(1);
	});

	it("a 403 without the code is returned", async () => {
		const onDisabled = vi.fn();
		const res = Response.json({ error: "no", code: "forbidden" }, { status: 403 });
		const f = withAccountDisabledGuard(async () => res, onDisabled, ORIGIN);
		expect(await f("/api/x")).toBe(res);
		expect(onDisabled).not.toHaveBeenCalled();
	});

	it("a cross-origin 403 is untouched", async () => {
		const onDisabled = vi.fn();
		const f = withAccountDisabledGuard(async () => disabled(), onDisabled, ORIGIN);
		expect((await f("http://other.test/api/x")).status).toBe(403);
		expect(onDisabled).not.toHaveBeenCalled();
	});

	it("a same-origin path outside /api/ is untouched", async () => {
		const onDisabled = vi.fn();
		const f = withAccountDisabledGuard(async () => disabled(), onDisabled, ORIGIN);
		expect((await f("/other")).status).toBe(403);
		expect(onDisabled).not.toHaveBeenCalled();
	});

	it("a non-JSON 403 is returned", async () => {
		const onDisabled = vi.fn();
		const f = withAccountDisabledGuard(async () => new Response("<html>", { status: 403 }), onDisabled, ORIGIN);
		expect((await f("/api/x")).status).toBe(403);
		expect(onDisabled).not.toHaveBeenCalled();
	});

	it("on /account-disabled the response is returned (no loop)", async () => {
		vi.stubGlobal("location", { pathname: ACCOUNT_DISABLED_PATH, replace: vi.fn() });
		const onDisabled = vi.fn();
		const f = withAccountDisabledGuard(async () => disabled(), onDisabled, ORIGIN);
		expect((await f("/api/auth/sign-out", { method: "POST" })).status).toBe(403);
		expect(onDisabled).not.toHaveBeenCalled();
	});
});

describe("composed as main.tsx installs them: withSessionEndedGuard(withAccountDisabledGuard(...))", () => {
	function composed(response: () => Response) {
		const map = new Map<string, string>();
		const state = createSessionEnded({
			storage: { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) },
			replaceLocation: () => undefined,
		});
		state.sessionSeen({ id: "u1", email: "a@x" }, "s1"); // armed, as a signed-in page is
		const onDisabled = vi.fn();
		const f = withSessionEndedGuard(withAccountDisabledGuard((async () => response()) as typeof fetch, onDisabled, ORIGIN), state, ORIGIN);
		return { state, onDisabled, f };
	}

	it("a disabled 403 expels and never marks the session ended (no re-login dialog)", async () => {
		const { state, onDisabled, f } = composed(disabled);
		expect(await never(f("/api/profile"))).toBe("pending");
		expect(onDisabled).toHaveBeenCalledTimes(1);
		expect(state.isEnded()).toBe(false);
	});

	it("a 401 still marks the session ended", async () => {
		const { state, onDisabled, f } = composed(() => Response.json({ error: "x" }, { status: 401 }));
		expect(await never(f("/api/profile"))).toBe("pending"); // held behind the re-login
		expect(state.isEnded()).toBe(true);
		expect(onDisabled).not.toHaveBeenCalled();
	});
});

describe("expelToAccountDisabledPage", () => {
	it("stands the unload guards down, freezes the session logic, replaces once; a persisted pageshow brings them back", () => {
		const replace = vi.fn();
		const listeners: ((e: Event) => void)[] = [];
		vi.stubGlobal("location", { pathname: "/profile", replace });
		vi.stubGlobal("addEventListener", (_t: string, l: (e: Event) => void) => void listeners.push(l));
		expelToAccountDisabledPage();
		expelToAccountDisabledPage();
		expect(replace).toHaveBeenCalledTimes(1);
		expect(replace).toHaveBeenCalledWith(accountEndedPath(0));
		expect(accountEndedPath(0)).toBe(`${ACCOUNT_DISABLED_PATH}?type=0`);
		expect(isUnloadGuardSuspended()).toBe(true);
		expect(getSessionEnded().isLeaving()).toBe(true);
		listeners[0]({ persisted: true } as unknown as Event);
		expect(isUnloadGuardSuspended()).toBe(false);
		expect(getSessionEnded().isLeaving()).toBe(false);
	});

	it("a removed account is sent to ?type=1", () => {
		const replace = vi.fn();
		vi.stubGlobal("location", { pathname: "/profile", replace });
		vi.stubGlobal("addEventListener", () => undefined);
		expelToAccountDisabledPage(1);
		expect(replace).toHaveBeenCalledWith(`${ACCOUNT_DISABLED_PATH}?type=1`);
	});
});
