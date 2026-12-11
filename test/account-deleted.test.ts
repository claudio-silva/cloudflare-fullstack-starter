import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, type DatabaseConnection, type Dialect, type Driver } from "kysely";
import { app } from "../src/worker/index";
import { createDb } from "../src/worker/db";
import { pruneExpiredAuthRows } from "../src/worker/lib/expired-auth-rows";
import { deleteMarkerQueries } from "../src/worker/lib/session-revocations";
import { deleteUser } from "../src/worker/lib/users";
import type { Database } from "../src/worker/types/database";
import { isAccountDeletedBody } from "../src/shared/account-status";

/**
 * A deleted account is told so (403 `account_deleted`), never that its session
 * expired: deleteUser (lib/users.ts) writes a marker for each live token in the
 * same atomic batch that removes the user, and the gate reads it only when the
 * request has no live session. Sibling of account-disabled.test.ts.
 */

// "local" so sign-ins are real (the "test" environment stubs the session).
const local = { ...env, ENVIRONMENT: "local" };
const json = { "content-type": "application/json" };
const cliKey = { "x-api-key": env.CLI_API_KEY as string };
const origin = new URL(local.APP_BASE_URL as string).origin;
const db = createDb(local);

let n = 0;
async function newUser(role = "user") {
	const email = `deleted-${Date.now()}-${n++}@example.com`;
	const res = await app.request("/api/cli/users", { method: "POST", headers: { ...json, ...cliKey }, body: JSON.stringify({ email, password: "password-123", role }) }, local);
	expect(res.status).toBe(200);
	const { userId } = (await res.json()) as { userId: string };
	return { id: userId, email };
}
async function signIn(email: string) {
	const res = await app.request("/api/auth/sign-in/email", { method: "POST", headers: json, body: JSON.stringify({ email, password: "password-123" }) }, local);
	expect(res.status).toBe(200);
	return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}
const tokenOf = (cookie: string) => decodeURIComponent(cookie.split("better-auth.session_token=")[1].split(";")[0]).split(".")[0];
const call = (path: string, cookie: string | null, init: { method?: string; env?: object } = {}) =>
	app.request(path, { method: init.method ?? "GET", headers: { ...(cookie ? { cookie } : {}), ...(init.method === "POST" ? { ...json, origin } : {}) }, body: init.method === "POST" ? "{}" : undefined }, init.env ?? local);
const ping = (cookie: string | null, e?: object) => call("/api/protected/ping", cookie, { env: e });
const cliDelete = (email: string) => app.request(`/api/cli/users/${encodeURIComponent(email)}`, { method: "DELETE", headers: cliKey }, local);
const markers = () => db.selectFrom("deleted_account_sessions").select("token").execute().then((r) => r.map((x) => x.token));

async function expectDeleted(res: Response) {
	expect(res.status).toBe(403);
	expect(isAccountDeletedBody(await res.json())).toBe(true);
}

describe("a deleted account is told so, never that its session expired", () => {
	it("answers a protected route with 403 account_deleted", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		expect((await ping(cookie)).status).toBe(200);
		expect((await cliDelete(u.email)).status).toBe(200);
		const res = await ping(cookie);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "account_deleted", level: "info", requestId: expect.any(String) });
	});

	it("answers get-session with 403 and no Set-Cookie, so the token is kept", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		await cliDelete(u.email);
		const res = await call("/api/auth/get-session", cookie);
		await expectDeleted(res);
		expect(res.headers.get("set-cookie")).toBeNull();
		await expectDeleted(await call("/api/auth/get-session", cookie));
	});

	it("answers the rest of the Better Auth catch-all with 403, and leaves sign-out alone", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		await cliDelete(u.email);
		await expectDeleted(await call("/api/auth/list-sessions", cookie));
		const out = await call("/api/auth/sign-out", cookie, { method: "POST" });
		expect(out.status).toBe(200);
		expect(out.headers.getSetCookie().find((c) => c.startsWith("better-auth.session_token="))).toMatch(/max-age=0/i);
	});

	it("covers every live token the user held, not just one", async () => {
		const u = await newUser();
		const [a, b] = [await signIn(u.email), await signIn(u.email)];
		await cliDelete(u.email);
		await expectDeleted(await ping(a));
		await expectDeleted(await ping(b));
	});

	it("keeps 401 unauthenticated for a request that never signed in, and for a normal sign-out", async () => {
		expect((await ping(null)).status).toBe(401);
		const u = await newUser();
		const cookie = await signIn(u.email);
		await call("/api/auth/sign-out", cookie, { method: "POST" });
		const res = await ping(cookie);
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ code: "unauthenticated" });
	});

	it("an account that was disabled and then deleted still answers account_deleted", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		const off = await app.request(`/api/cli/users/${encodeURIComponent(u.email)}/enabled`, { method: "PUT", headers: { ...json, ...cliKey }, body: JSON.stringify({ enabled: false }) }, local);
		expect(off.status).toBe(200);
		expect(await (await ping(cookie)).json()).toMatchObject({ code: "account_disabled" });
		expect((await cliDelete(u.email)).status).toBe(200);
		await expectDeleted(await ping(cookie));
	});
});

describe("every delete path writes the markers", () => {
	it("the CLI delete", async () => {
		const u = await newUser();
		const token = tokenOf(await signIn(u.email));
		expect(await markers()).not.toContain(token);
		expect((await cliDelete(u.email)).status).toBe(200);
		expect(await markers()).toContain(token);
	});

	it("an administrator deleting the user in the admin area", async () => {
		const admin = await newUser("superadmin");
		const adminCookie = await signIn(admin.email);
		const u = await newUser();
		const cookie = await signIn(u.email);
		const res = await app.request(`/api/admin/users/${u.id}`, { method: "DELETE", headers: { cookie: adminCookie } }, local);
		expect(res.status).toBe(204);
		await expectDeleted(await ping(cookie));
		expect((await ping(adminCookie)).status).toBe(200); // the actor is untouched
	});

	it("the user deleting their own account", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		const other = await signIn(u.email); // another tab of the same user
		expect((await call("/api/profile", cookie, { method: "DELETE" })).status).toBe(200);
		await expectDeleted(await ping(cookie));
		await expectDeleted(await ping(other));
	});

	it("the delete also leaves the sign-in log row", async () => {
		const u = await newUser();
		await signIn(u.email);
		await cliDelete(u.email);
		const rows = await db.selectFrom("login_events").select("event").where("email", "=", u.email).where("event", "=", "user-deleted").execute();
		expect(rows).toHaveLength(1);
	});
});

describe("the delete is one atomic batch", () => {
	it("a delete the database refuses leaves everything as it was: user, sessions, log row and markers", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		const token = tokenOf(cookie);
		// A project table whose row has no cascade: removing the user violates it, as the user's last statement.
		await env.DB.exec("create table if not exists deleted_probe (id integer primary key, user_id text not null references users(id))");
		await env.DB.prepare("insert into deleted_probe (user_id) values (?)").bind(u.id).run();
		const logRows = () => db.selectFrom("login_events").select("id").where("email", "=", u.email).where("event", "=", "user-deleted").execute();
		const before = (await logRows()).length;

		await expect(deleteUser(db, u, { actorId: null, origin: { ip: null, userAgent: null, country: null } })).rejects.toThrow();

		expect(await db.selectFrom("users").select("id").where("id", "=", u.id).execute()).toHaveLength(1);
		expect((await db.selectFrom("sessions").select("id").where("userId", "=", u.id).execute()).length).toBeGreaterThan(0);
		expect(await markers()).not.toContain(token);
		expect(await logRows()).toHaveLength(before);
		// And the tab still has its session.
		expect((await ping(cookie)).status).toBe(200);
		await env.DB.exec("drop table deleted_probe");
	});
});

describe("the marker is read once, and only when it can matter", () => {
	function spied() {
		const statements: string[] = [];
		const proxy = new Proxy(env.DB, {
			get(target, prop) {
				const value = Reflect.get(target, prop, target);
				if (prop === "prepare") return (sql: string) => (statements.push(sql), target.prepare(sql));
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		// (Kysely's one-off table introspection names every table; that is not a marker read.)
		const reads = () => statements.filter((s) => s.includes("deleted_account_sessions") && !s.includes("pragma_table_info"));
		return { env: { ...local, DB: proxy }, statements, reads };
	}

	it("reads nothing on the success path", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		const spy = spied();
		expect((await ping(cookie, spy.env)).status).toBe(200);
		expect(spy.statements.length).toBeGreaterThan(0);
		expect(spy.reads()).toEqual([]);
	});

	it("reads once on the failed path (one statement covers both kinds of marker)", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		await cliDelete(u.email);
		const spy = spied();
		await expectDeleted(await ping(cookie, spy.env));
		expect(spy.reads()).toHaveLength(1);
		expect(spy.reads()[0]).toContain("session_revocations"); // the disabled branch rides in the same statement
	});
});

describe("expired markers go", () => {
	const row = (token: string, expires: number) => ({ token, expires_at: new Date(expires).toISOString(), created_at: new Date().toISOString() });

	it("the cron prunes them and keeps live ones", async () => {
		await db.insertInto("deleted_account_sessions").values([row("cron-expired", Date.now() - 60_000), row("cron-live", Date.now() + 3_600_000)]).execute();
		await pruneExpiredAuthRows(local);
		const left = await markers();
		expect(left).toContain("cron-live");
		expect(left).not.toContain("cron-expired");
	});

	it("the next delete prunes them too", async () => {
		await db.insertInto("deleted_account_sessions").values(row("batch-expired", Date.now() - 60_000)).execute();
		const u = await newUser();
		await signIn(u.email);
		await cliDelete(u.email);
		expect(await markers()).not.toContain("batch-expired");
	});

	it("an expired marker no longer answers account_deleted", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		await cliDelete(u.email);
		await db.updateTable("deleted_account_sessions").set({ expires_at: new Date(Date.now() - 1000).toISOString() }).where("token", "=", tokenOf(cookie)).execute();
		expect((await ping(cookie)).status).toBe(401);
	});
});

// Compile-only: a Kysely on each dialect that never connects, to see the SQL the portable inserts produce.
function compiling(kind: "sqlite" | "mysql" | "postgres") {
	const make = {
		sqlite: { adapter: () => new SqliteAdapter(), compiler: () => new SqliteQueryCompiler(), introspector: (d: Kysely<unknown>) => new SqliteIntrospector(d) },
		mysql: { adapter: () => new MysqlAdapter(), compiler: () => new MysqlQueryCompiler(), introspector: (d: Kysely<unknown>) => new MysqlIntrospector(d) },
		postgres: { adapter: () => new PostgresAdapter(), compiler: () => new PostgresQueryCompiler(), introspector: (d: Kysely<unknown>) => new PostgresIntrospector(d) },
	}[kind];
	const dialect: Dialect = {
		createAdapter: make.adapter,
		createQueryCompiler: make.compiler,
		createIntrospector: make.introspector,
		createDriver: (): Driver => ({ init: async () => {}, acquireConnection: async () => ({}) as DatabaseConnection, beginTransaction: async () => {}, commitTransaction: async () => {}, rollbackTransaction: async () => {}, releaseConnection: async () => {}, destroy: async () => {} }),
	};
	return new Kysely<Database>({ dialect });
}

describe("the delete markers are portable", () => {
	const sqls = (kind: "sqlite" | "mysql" | "postgres") => deleteMarkerQueries(compiling(kind), "u1", new Date("2030-01-01"), kind).map((q) => q.sql.toLowerCase());

	it("uses INSERT IGNORE on MySQL, never ON CONFLICT", () => {
		const inserts = sqls("mysql").filter((s) => s.startsWith("insert"));
		expect(inserts).toHaveLength(2);
		for (const s of inserts) {
			expect(s).toContain("insert ignore into");
			expect(s).not.toContain("on conflict");
		}
	});

	it("uses ON CONFLICT DO NOTHING on SQLite and PostgreSQL", () => {
		for (const kind of ["sqlite", "postgres"] as const) {
			const inserts = sqls(kind).filter((s) => s.startsWith("insert"));
			expect(inserts).toHaveLength(2);
			for (const s of inserts) expect(s).toContain("on conflict do nothing");
		}
	});
});

// Last in the file: it removes every user of this file's database.
describe("the development wipe (DELETE /api/cli/users) is a plain clean slate", () => {
	const wipe = () => app.request("/api/cli/users", { method: "DELETE", headers: cliKey }, local);
	const tables = ["sessions", "session_revocations", "deleted_account_sessions", "verifications", "accounts", "users", "login_events", "user_stats"] as const;
	const count = async (table: (typeof tables)[number]) => (await db.selectFrom(table).selectAll().execute()).length;
	const state = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await count(t)])));

	it("a batch the database refuses changes nothing", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		await env.DB.exec("create table if not exists wipe_probe (id integer primary key, user_id text not null references users(id))");
		await env.DB.prepare("insert into wipe_probe (user_id) values (?)").bind(u.id).run(); // no cascade: the users delete, mid-batch, is refused
		const before = await state();
		expect(before.users).toBeGreaterThan(0);
		expect(before.sessions).toBeGreaterThan(0);

		const res = await wipe();
		expect(res.status).toBeGreaterThanOrEqual(500);
		expect(await state()).toEqual(before); // the sessions deleted earlier in the batch are back
		expect((await ping(cookie)).status).toBe(200); // the tab still has its session
		await env.DB.exec("drop table wipe_probe");
	});

	it("is refused in production, and deletes nothing", async () => {
		const before = await state();
		expect(before.users).toBeGreaterThan(0);
		const res = await app.request("/api/cli/users", { method: "DELETE", headers: cliKey }, { ...env, ENVIRONMENT: "production" });
		expect(res.status).toBe(403);
		expect(await state()).toEqual(before);
	});

	it("empties every auth table in one call and writes no markers or log rows", async () => {
		for (let i = 0; i < 6; i++) {
			const u = await newUser();
			await signIn(u.email);
			await db.insertInto("verifications").values({ id: `wipe-v-${u.id}`, identifier: u.email, value: "x", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).execute();
		}
		const off = await newUser();
		const offCookie = await signIn(off.email);
		const disable = await app.request(`/api/cli/users/${encodeURIComponent(off.email)}/enabled`, { method: "PUT", headers: { ...json, ...cliKey }, body: JSON.stringify({ enabled: false }) }, local);
		expect(disable.status).toBe(200);
		expect(await (await ping(offCookie)).json()).toMatchObject({ code: "account_disabled" });
		await db.insertInto("verifications").values({ id: "wipe-v-other", identifier: "nobody-wipe@example.com", value: "x", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).execute();
		const before = await count("users");
		expect(before).toBeGreaterThan(4);
		expect((await count("session_revocations"))).toBeGreaterThan(0); // the disabled user's marker is among what goes
		const res = await wipe();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true, message: "Deleted all users", deletedCount: before });
		expect(await state()).toEqual(Object.fromEntries(tables.map((t) => [t, 0]))); // empty, so no marker or user-deleted row either
	});

	it("answers deletedCount 0 when there is nobody left", async () => {
		const res = await wipe();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ success: true, deletedCount: 0 });
	});
});
