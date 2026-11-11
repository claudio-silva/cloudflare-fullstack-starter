import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeError, installHttpLayer } from "../src/react-app/lib/http/interceptor";
import { http } from "../src/react-app/lib/http/http";
import { HandledHttpError } from "../src/react-app/lib/http/handled-error";
import { configureConnectivity, connectivityStore, OFFLINE_HEADER } from "../src/react-app/lib/http/connectivity";
import { noteServerVersion, postponeUpdate, resetVersionState, updateStore } from "../src/react-app/lib/http/version";
import { flushReports, pendingReports, reportClientError, resetReporter } from "../src/react-app/lib/http/reporter";
import { setTranslator } from "../src/react-app/lib/i18n";
import { APP_VERSION } from "../src/shared/app-version";

/** A later version on the same compatibility line as this build: a soft update. */
const compatible = (bump: number) => {
	const [major, minor] = APP_VERSION.split(".").map(Number);
	return major === 0 ? `0.${minor}.${100 + bump}` : `${major}.${minor + 1 + bump}.0`;
};
/** A version this build cannot work with: a hard update. */
const incompatible = "999.0.0";
import { APP_VERSION_HEADER, CLIENT_INCOMPATIBLE_CODE, CLIENT_VERSION_HEADER, type ApiErrorBody } from "../src/shared/http-contract";

/**
 * The browser half of the HTTP contract (src/react-app/lib/http/). What has
 * to hold, so that call sites can stay free of error handling:
 *
 *  - only calls that opt in (a `handles` key other than `null`, which `http()`
 *    adds) have their error responses handled; plain `fetch` gets every status
 *    as it would without the layer, so code unaware of it keeps working;
 *  - an error response is shown once, by the layer, and the call rejects with
 *    `HandledHttpError` — the caller's code after `await http()` never runs;
 *  - a status listed in `handles` is the caller's, untouched;
 *  - a lost connection holds every same-origin request, aware or not, unless an
 *    offline handler answers it; only the oldest is tried, and the rest follow
 *    in order once it gets through — writes included, with the same
 *    `Idempotency-Key` — and Cancel gives them up;
 *  - `online` is announced only once everything held has been answered;
 *  - every API request says which version sent it, and every response's
 *    version is checked.
 */

const toasts = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

type Call = { url: string; method: string; headers: Headers };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
/** An error response the app itself produced: it carries the version header. */
const appError = (status: number, body: ApiErrorBody) => json(status, body, { [APP_VERSION_HEADER]: APP_VERSION });

/**
 * A fake network. `respond` answers API calls; `offline()` makes every call
 * fail as a dropped connection would, probes included, until `online()`.
 * `maintenance()` answers everything with the Worker's maintenance 503.
 */
function fakeNetwork(respond: (url: string, init?: RequestInit) => Response | Promise<Response> = () => appOk()) {
	const calls: Call[] = [];
	let offline = false;
	let maintenance = false;
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "object" && !(input instanceof URL) ? new URL(input.url).pathname : String(input);
		calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers) });
		if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
		if (offline) throw new TypeError("Failed to fetch");
		if (maintenance) return json(503, { code: "maintenance" }, { "x-maintenance": "1" });
		if (url === "/api/ping") return new Response(null, { status: 204, headers: { [APP_VERSION_HEADER]: APP_VERSION } });
		return respond(url, init);
	});
	return {
		calls,
		fetchImpl,
		sent: (url: string) => calls.filter((c) => c.url === url),
		offline: () => { offline = true; },
		online: () => { offline = false; },
		maintenance: (on: boolean) => { maintenance = on; },
	};
}
const appOk = (body: unknown = {}) => json(200, body, { [APP_VERSION_HEADER]: APP_VERSION });

let uninstall: (() => void) | undefined;
const onUnauthorized = vi.fn();

function install(network: ReturnType<typeof fakeNetwork>, options: Parameters<typeof installHttpLayer>[0] = {}) {
	vi.stubGlobal("fetch", network.fetchImpl);
	uninstall = installHttpLayer({ onUnauthorized, reportErrors: false, maintenance: { pollScheduleMs: [1], maxWaitMs: 5_000 }, ...options });
	configureConnectivity({ scheduleMs: [5] });
}

const rejection = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a rejection"); }, (e: unknown) => e);

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => undefined));
afterEach(() => {
	uninstall?.();
	uninstall = undefined;
	resetVersionState();
	setTranslator(null);
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

describe("error responses", () => {
	it("shows the server's message once and rejects, so the caller's next line never runs", async () => {
		const network = fakeNetwork(() => appError(403, { error: "You can't edit someone else's post.", code: "post_not_owned" }));
		install(network);

		const error = await rejection(http("/api/posts/1", { method: "PUT" }));
		expect(error).toBeInstanceOf(HandledHttpError);
		expect(error).toMatchObject({ status: 403, message: "You can't edit someone else's post." });
		expect(toasts.warning).toHaveBeenCalledTimes(1);
		expect(toasts.warning.mock.calls[0][0]).toBe("You can't edit someone else's post.");
	});

	it("lets the app translate a server message by its code", async () => {
		install(fakeNetwork(() => appError(403, { error: "You can't edit someone else's post.", code: "post_not_owned" })));
		setTranslator((key) => (key === "error.post_not_owned" ? "Não podes editar o artigo de outra pessoa." : undefined));

		await rejection(http("/api/posts/1"));
		expect(toasts.warning.mock.calls[0][0]).toBe("Não podes editar o artigo de outra pessoa.");
	});

	it("hands a status listed in `handles` to the caller, untouched and unannounced", async () => {
		install(fakeNetwork(() => appError(404, { error: "Not found." })));

		const res = await http("/api/posts/1", { handles: [404] });
		expect(res.status).toBe(404);
		expect(toasts.warning).not.toHaveBeenCalled();
	});

	it("re-checks the session on a 401", async () => {
		install(fakeNetwork(() => appError(401, { error: "Your session has expired.", code: "unauthenticated" })));

		await rejection(http("/api/profile"));
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
	});

	it("leaves a call without `handles` alone: no message, no rejection, no header", async () => {
		const network = fakeNetwork(() => appError(403, { error: "No." }));
		install(network);

		const res = await fetch("/api/posts/1", { method: "PUT" });
		expect(res.status).toBe(403);
		expect(toasts.warning).not.toHaveBeenCalled();
		expect(network.sent("/api/posts/1")[0].headers.has(CLIENT_VERSION_HEADER)).toBe(false);
	});

	it("treats `handles: null` like no key at all, so the layer can be switched off per call", async () => {
		install(fakeNetwork(() => json(401, { message: "Invalid email or password" })));

		const res = await http("/api/auth/sign-in/email", { method: "POST", handles: null });
		expect(res.status).toBe(401);
		expect(toasts.warning).not.toHaveBeenCalled();
		expect(onUnauthorized).not.toHaveBeenCalled();
	});

	it("hands errors to `onError`, and with `ui: { errors: false }` shows no toast", async () => {
		const onError = vi.fn();
		install(fakeNetwork(() => appError(409, { error: "Already taken." })), { onError, ui: { errors: false } });

		await rejection(http("/api/posts"));
		expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Already taken.", status: 409, level: "warning" }));
		expect(toasts.warning).not.toHaveBeenCalled();
	});

	it("shows a 5xx as an error, and rejects with its status", async () => {
		install(fakeNetwork(() => appError(500, { error: "Something went wrong on our side.", code: "internal", requestId: "abc" })));

		expect(await rejection(http("/api/posts"))).toMatchObject({ status: 500 });
		expect(toasts.error).toHaveBeenCalledTimes(1);
	});
});

describe("what the user is told", () => {
	it("in production, never the cause of an unexpected error — only a reference", () => {
		const body: ApiErrorBody = { error: "Something went wrong on our side.", code: "internal", requestId: "ray-1", debug: { message: "db down" } };
		const shown = describeError(500, body, true, true);
		expect(shown.level).toBe("error");
		expect(shown.message).not.toContain("db down");
		expect(shown.description).toBe("Reference: ray-1");
	});

	it("in production, the server's own message for an anticipated failure", () => {
		expect(describeError(409, { error: "Already taken." }, true, true)).toMatchObject({ message: "Already taken.", level: "warning" });
	});

	it("in production, a generic message when the response did not come from the app", () => {
		// A proxy or firewall's body is not written for our users.
		expect(describeError(403, { error: "Blocked by policy 42" }, false, true).message).toBe("You are not allowed to do that.");
	});

	it("outside production, the real cause", () => {
		const shown = describeError(500, { error: "x", code: "internal", requestId: "ray-1", debug: { message: "db down" } }, true, false);
		expect(shown.description).toContain("db down");
		expect(shown.description).toContain("HTTP 500");
	});

	it("the demo's write refusal is plain, with no status, code or reference, even outside production (D35)", () => {
		const body: ApiErrorBody = { error: "This is a demo: changes are turned off.", code: "demo_read_only", level: "info", requestId: "ray-9" };
		for (const production of [true, false]) {
			const shown = describeError(403, body, true, production);
			expect(shown).toEqual({ message: "This is a demo: changes are turned off.", level: "info" });
		}
		// Other refusals keep the technical detail outside production.
		expect(describeError(403, { ...body, code: "forbidden" }, true, false).description).toContain("HTTP 403");
	});

	it("honours the level the server chose", () => {
		expect(describeError(409, { error: "Saved as a draft.", level: "info" }, true, true).level).toBe("info");
	});
});

describe("a lost connection", () => {
	const state = () => connectivityStore.get().state;
	const offlineWith = async <T,>(network: ReturnType<typeof fakeNetwork>, ...pending: Promise<T>[]) => {
		await vi.waitFor(() => expect(state()).toBe("offline"));
		network.online();
		return Promise.all(pending);
	};

	it("holds a read and sends it again by itself once the app is reachable", async () => {
		const network = fakeNetwork(() => appOk({ posts: [] }));
		install(network);
		network.offline();

		const pending = http("/api/posts");
		await vi.waitFor(() => expect(http.online).toBe(false));
		network.online();

		expect(await (await pending).json()).toEqual({ posts: [] });
		expect(http.online).toBe(true);
		expect(http.state).toBe("online");
	});

	it("holds a call that does not know the layer too, and hands it its status untouched", async () => {
		const network = fakeNetwork(() => appError(403, { error: "No." }));
		install(network);
		network.offline();

		const pending = fetch("/api/posts", { method: "POST", body: "{}" });
		const [res] = await offlineWith(network, pending);
		expect(res.status).toBe(403);
		expect(toasts.warning).not.toHaveBeenCalled();
	});

	it("treats the edge's 502 like a lost connection, but not a 502 from the app", async () => {
		let edge = true;
		const network = fakeNetwork(() => (edge ? new Response("Bad gateway", { status: 502 }) : appOk({ ok: 1 })));
		install(network);

		const pending = http("/api/posts");
		await vi.waitFor(() => expect(state()).toBe("offline"));
		edge = false;
		expect(await (await pending).json()).toEqual({ ok: 1 });
		expect(toasts.error).not.toHaveBeenCalled();
	});

	it("sends a held write again by itself, with the same Idempotency-Key", async () => {
		const network = fakeNetwork(() => appOk({ saved: true }));
		install(network);
		network.offline();

		const [res] = await offlineWith(network, http("/api/posts", { method: "POST", body: "{}" }));
		expect(await res.json()).toEqual({ saved: true });
		const [first, retry] = network.sent("/api/posts");
		expect(first.headers.get("Idempotency-Key")).toBeTruthy();
		expect(retry.headers.get("Idempotency-Key")).toBe(first.headers.get("Idempotency-Key"));
	});

	it("sends nothing made while offline: the oldest held request is the check, the rest follow in order", async () => {
		const network = fakeNetwork(() => appOk());
		install(network);
		network.offline();

		const a = http("/api/a", { method: "POST", body: "1" });
		await vi.waitFor(() => expect(state()).toBe("offline"));
		const b = http("/api/b", { method: "DELETE" });
		const c = fetch("/api/c");
		await vi.waitFor(() => expect(network.sent("/api/a").length).toBeGreaterThan(2));
		expect(network.sent("/api/b")).toHaveLength(0);
		expect(network.sent("/api/c")).toHaveLength(0);

		network.online();
		await Promise.all([a, b, c]);
		const order = network.calls.map((call) => call.url).filter((url) => url !== "/api/ping");
		expect(order.slice(-3)).toEqual(["/api/a", "/api/b", "/api/c"]);
		expect(network.sent("/api/b")).toHaveLength(1);
	});

	it("on Cancel, rejects a call that knows the layer as handled, and gives one that does not what fetch would have", async () => {
		const network = fakeNetwork();
		install(network);
		network.offline();

		const aware = rejection(http("/api/a"));
		const unaware = rejection(fetch("/api/b", { method: "DELETE" }));
		await vi.waitFor(() => expect(connectivityStore.get().held).toBe(2));
		http.cancelHeld();

		expect(await aware).toMatchObject({ status: 0, handled: true });
		expect(await unaware).toBeInstanceOf(TypeError);
		expect(connectivityStore.get().held).toBe(0);
	});

	it("lets a caller that handles network failures (`handles: [0]`) see the error itself", async () => {
		const network = fakeNetwork();
		install(network);
		network.offline();

		expect(await rejection(http("/api/a", { handles: [0] }))).toBeInstanceOf(TypeError);
		expect(connectivityStore.get().held).toBe(0);
	});

	it("leaves excluded paths and `handles: \"all\"` alone: their failures come straight back", async () => {
		const network = fakeNetwork();
		install(network, { exclude: ["/api/sync/"] });
		network.offline();

		expect(await rejection(fetch("/api/sync/pull"))).toBeInstanceOf(TypeError);
		expect(await rejection(http("/api/a", { handles: "all" }))).toBeInstanceOf(TypeError);
		expect(connectivityStore.get().held).toBe(0);
	});

	it("does not hold anything behind a request that fails on its own while the server answers", async () => {
		// A browser extension or a proxy blocking one URL looks exactly like a lost network.
		const network = fakeNetwork((url) => {
			if (url === "/api/blocked") throw new TypeError("Failed to fetch");
			return appOk();
		});
		install(network);

		expect(await rejection(http("/api/blocked"))).toBeInstanceOf(TypeError);
		expect(http.state).toBe("online");
		expect((await http("/api/fine")).status).toBe(200);
	});
});

describe("guards", () => {
	it("compose in order around maintenance: the first is outermost, and each sees the request before the network", async () => {
		const order: string[] = [];
		const guard = (name: string) => (next: typeof fetch): typeof fetch => async (input, init) => {
			order.push(`${name}>`);
			const response = await next(input, init);
			order.push(`<${name}`);
			return response;
		};
		const network = fakeNetwork(() => {
			order.push("network");
			return appOk();
		});
		install(network, { guards: [guard("a"), guard("b")] });

		await http("/api/posts");
		expect(order).toEqual(["a>", "b>", "network", "<b", "<a"]);
	});

	it("sit outside maintenance: a request a guard holds is not sent until it lets it go", async () => {
		const network = fakeNetwork();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		install(network, { guards: [(next) => async (input, init) => (await gate, next(input, init))] });

		const pending = http("/api/posts");
		await new Promise((r) => setTimeout(r, 10));
		expect(network.sent("/api/posts")).toHaveLength(0);
		release();
		expect((await pending).status).toBe(200);
		expect(network.sent("/api/posts")).toHaveLength(1);
	});

	it("are skipped by `handles: \"all\"`, excluded paths and other origins", async () => {
		const seen: string[] = [];
		vi.stubGlobal("location", { origin: "http://localhost", href: "http://localhost/" });
		const network = fakeNetwork();
		install(network, {
			exclude: ["/api/sync/"],
			guards: [(next) => (input, init) => (seen.push(String(input)), next(input, init))],
		});

		await http("/api/a", { handles: "all" });
		await fetch("/api/sync/pull");
		await fetch("https://other.example/api/x").catch(() => undefined);
		expect(seen).toEqual([]);
		await http("/api/b");
		expect(seen).toEqual(["/api/b"]);
	});
});

describe("offline handlers", () => {
	const cached = () => json(200, { posts: ["from IndexedDB"] });

	it("answer from local data while offline, marked as such, in the order they were added", async () => {
		const network = fakeNetwork();
		install(network);
		const seen: string[] = [];
		http.addOfflineHandler((req) => {
			seen.push(`first ${req.method} ${new URL(req.url).pathname}`);
			return undefined;
		});
		http.addOfflineHandler(async (req) => (new URL(req.url).pathname === "/api/posts" ? cached() : undefined));
		network.offline();

		const res = await http("/api/posts");
		expect(await res.json()).toEqual({ posts: ["from IndexedDB"] });
		expect(res.headers.get(OFFLINE_HEADER)).toBe("1");
		expect(seen).toEqual(["first GET /api/posts"]);
		expect(http.state).toBe("offline");
	});

	it("are asked first while offline, and a request they answer is never sent", async () => {
		const network = fakeNetwork();
		install(network);
		http.addOfflineHandler((req) => (new URL(req.url).pathname === "/api/posts" ? cached() : undefined));
		network.offline();

		const held = http("/api/other");
		await vi.waitFor(() => expect(http.state).toBe("offline"));
		const before = network.sent("/api/posts").length;
		await http("/api/posts");
		expect(network.sent("/api/posts")).toHaveLength(before);

		network.online();
		await held;
	});

	it("see the request's body, and get it again however often they are asked", async () => {
		const network = fakeNetwork();
		install(network);
		const bodies: unknown[] = [];
		http.addOfflineHandler(async (req) => {
			bodies.push(await req.json());
			return json(201, { queued: true });
		});
		network.offline();

		await http("/api/posts", { method: "POST", body: JSON.stringify({ title: "Hi" }) });
		await http("/api/posts", { method: "POST", body: JSON.stringify({ title: "Again" }) });
		expect(bodies).toEqual([{ title: "Hi" }, { title: "Again" }]);
	});

	it("answer during maintenance too", async () => {
		const network = fakeNetwork();
		install(network, { maintenance: { pollScheduleMs: [60_000], maxWaitMs: 5_000 } });
		http.addOfflineHandler(() => cached());
		network.maintenance(true);

		const res = await http("/api/posts");
		expect(res.headers.get(OFFLINE_HEADER)).toBe("1");
		await vi.waitFor(() => expect(http.state).toBe("maintenance"));
	});
});

describe("announcing the connection", () => {
	// The window, as far as these events go (the Workers typings know only their own).
	const window = globalThis as unknown as EventTarget;
	const announced: string[] = [];
	const listen = (event: Event) => {
		announced.push(event.type);
	};
	beforeEach(() => {
		announced.length = 0;
		for (const type of ["app:online", "app:offline", "app:maintenance"]) window.addEventListener(type, listen);
	});
	afterEach(() => {
		for (const type of ["app:online", "app:offline", "app:maintenance"]) window.removeEventListener(type, listen);
	});

	it("announces `online` only once everything held has been answered, with `http.online` already true", async () => {
		const network = fakeNetwork();
		install(network);
		let onlineWhenAnnounced: boolean | undefined;
		window.addEventListener("app:online", () => {
			onlineWhenAnnounced = http.online;
		}, { once: true });
		const states: string[] = [];
		http.subscribe((next) => states.push(next));
		network.offline();

		const a = http("/api/a");
		await vi.waitFor(() => expect(http.state).toBe("offline"));
		const b = http("/api/b");
		network.online();
		await Promise.all([a, b]);

		expect(announced).toEqual(["app:offline", "app:online"]);
		expect(onlineWhenAnnounced).toBe(true);
		expect(states).toEqual(["offline", "reconnecting", "online"]);
	});

	it("announces nothing when the connection drops again while the held requests are being sent", async () => {
		const network = fakeNetwork((url) => {
			// The first held request gets through, and the network drops right after.
			if (url === "/api/a") network.offline();
			return appOk();
		});
		install(network);
		network.offline();

		const a = http("/api/a");
		await vi.waitFor(() => expect(http.state).toBe("offline"));
		const b = http("/api/b");
		network.online();
		await a;
		await vi.waitFor(() => expect(http.state).toBe("offline"));
		expect(announced).toEqual(["app:offline"]);
		expect(http.online).toBe(false);

		network.online();
		await b;
		expect(announced).toEqual(["app:offline", "app:online"]);
	});

	it("runs beforeReconnect hooks after the server answers and before anything held is sent", async () => {
		const network = fakeNetwork();
		install(network);
		const order: string[] = [];
		http.beforeReconnect(async () => {
			order.push(`hook (after ${network.calls.at(-1)?.url})`);
		});
		network.offline();

		const a = http("/api/a", { method: "POST", body: "1" });
		await vi.waitFor(() => expect(http.state).toBe("offline"));
		network.online();
		await a;
		order.push(...network.calls.slice(-1).map((call) => call.url));
		expect(order).toEqual(["hook (after /api/ping)", "/api/a"]);
	});

	it("goes offline on the browser's `offline` event, and tries at once on `online`", async () => {
		const network = fakeNetwork();
		install(network);
		configureConnectivity({ scheduleMs: [60_000] });
		vi.stubGlobal("navigator", { onLine: false });
		window.dispatchEvent(new Event("offline"));
		expect(http.state).toBe("offline");
		expect(connectivityStore.get().phase).toBe("waiting-for-network");

		const pending = http("/api/a");
		await vi.waitFor(() => expect(connectivityStore.get().held).toBe(1));
		expect(network.sent("/api/a")).toHaveLength(0);

		vi.stubGlobal("navigator", { onLine: true });
		window.dispatchEvent(new Event("online"));
		// Well before the 60 s countdown would have run out.
		expect((await pending).status).toBe(200);
		expect(http.state).toBe("online");
	});
});

describe("versions", () => {
	it("tells the server which version sent an API request, and leaves other requests alone", async () => {
		const network = fakeNetwork();
		install(network);

		await http("/api/posts");
		await fetch("/assets/logo.svg");
		expect(network.sent("/api/posts")[0].headers.get(CLIENT_VERSION_HEADER)).toBe(APP_VERSION);
		expect(network.sent("/assets/logo.svg")[0].headers.has(CLIENT_VERSION_HEADER)).toBe(false);
	});

	it("offers the update once, and after 'Later' never again", async () => {
		let version = compatible(0);
		install(fakeNetwork(() => json(200, {}, { [APP_VERSION_HEADER]: version })));

		await http("/api/posts");
		expect(updateStore.get()).toEqual({ status: "available", serverVersion: compatible(0), deadline: null });

		postponeUpdate();
		version = compatible(1);
		await http("/api/posts");
		expect(updateStore.get().status).toBe("pending");
	});

	it("after 'Postpone', updates by itself when the grace period runs out", () => {
		vi.useFakeTimers();
		const reload = vi.fn();
		vi.stubGlobal("location", { reload });
		try {
			noteServerVersion(compatible(0));
			postponeUpdate(10);
			expect(updateStore.get()).toMatchObject({ status: "pending", deadline: Date.now() + 600_000 });
			vi.advanceTimersByTime(599_999);
			expect(reload).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(reload).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("requires the update, with no way to postpone, when the server is a major version away", async () => {
		let version = compatible(0);
		install(fakeNetwork(() => json(200, {}, { [APP_VERSION_HEADER]: version })));
		await http("/api/posts");
		postponeUpdate();
		// A breaking release overrides one already postponed.
		version = incompatible;
		await http("/api/posts");
		expect(updateStore.get()).toMatchObject({ status: "required", serverVersion: incompatible, deadline: null });
	});

	it("requires the update when the server refuses this version, with no toast and no way to postpone", async () => {
		const reload = vi.fn();
		install(fakeNetwork(() => appError(426, { error: "This page is out of date.", code: CLIENT_INCOMPATIBLE_CODE })));

		const error = await rejection(http("/api/posts"));
		expect(error).toBeInstanceOf(HandledHttpError);
		expect(updateStore.get().status).toBe("required");
		expect(toasts.warning).not.toHaveBeenCalled();
		expect(toasts.error).not.toHaveBeenCalled();

		vi.stubGlobal("location", { reload });
		postponeUpdate();
		expect(updateStore.get()).toMatchObject({ status: "required", deadline: null });
	});

	it("does nothing while the server runs the same version", async () => {
		install(fakeNetwork());
		await http("/api/posts");
		expect(updateStore.get().status).toBe("current");
	});
});

describe("client error reports", () => {
	const sent: string[] = [];
	beforeEach(() => {
		sent.length = 0;
		resetReporter((body) => sent.push(body));
	});
	afterEach(() => resetReporter(null));

	it("sends each distinct error once per page", () => {
		for (let i = 0; i < 50; i++) reportClientError({ kind: "error", message: "TypeError: x is undefined" });
		expect(pendingReports()).toHaveLength(1);
	});

	it("stops at the per-page cap, however many distinct errors there are", () => {
		for (let i = 0; i < 100; i++) reportClientError({ kind: "error", message: `error ${i}` });
		expect(pendingReports()).toHaveLength(25);
	});

	it("sends in batches the server accepts", () => {
		for (let i = 0; i < 25; i++) reportClientError({ kind: "error", message: `error ${i}` });
		flushReports();
		flushReports();
		flushReports();
		expect(sent.map((b) => (JSON.parse(b) as { reports: unknown[] }).reports.length)).toEqual([10, 10, 5]);
	});

	it("truncates what it sends", () => {
		reportClientError({ kind: "error", message: "x".repeat(5_000) });
		expect(pendingReports()[0].message).toHaveLength(1_000);
	});
});
