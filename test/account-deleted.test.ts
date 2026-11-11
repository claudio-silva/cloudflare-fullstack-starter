import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, type DatabaseConnection, type Dialect, type Driver } from "kysely";
import { app } from "../src/worker/index";
import { createDb } from "../src/worker/db";
import { pruneExpiredAuthRows } from "../src/worker/lib/expired-auth-rows";
import { deleteMarkerQueries } from "../src/worker/lib/session-revocations";
import { deleteAllUsers, deleteUser, deleteUsersQueries } from "../src/worker/lib/users";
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

describe("the bulk delete is the same statement list, set-based, on every dialect", () => {
	const by = { actorId: null, origin: { ip: "203.0.113.9", userAgent: "cli", country: null } };
	const sqls = (kind: "sqlite" | "mysql" | "postgres", scope: Parameters<typeof deleteUsersQueries>[1]) =>
		deleteUsersQueries(compiling(kind), scope, by, new Date("2030-01-01"), kind).map((q) => q.sql.toLowerCase());

	it("has the same nine steps for one user and for everyone, in the same order", () => {
		const step = (s: string) => s.replace(/\s.*/, "") + " " + (s.match(/(?:into|from) "?(\w+)/)?.[1] ?? "");
		for (const kind of ["sqlite", "mysql", "postgres"] as const) {
			const one = sqls(kind, { id: "u1", email: "a@example.com" }).map(step);
			expect(sqls(kind, "everyone").map(step)).toEqual(one);
			expect(one).toHaveLength(9);
		}
	});

	it("for everyone, selects from the tables instead of binding one user", () => {
		for (const kind of ["sqlite", "mysql", "postgres"] as const) {
			const all = sqls(kind, "everyone");
			expect(all.filter((s) => s.startsWith("insert")).every((s) => s.includes(" select "))).toBe(true);
			expect(all.find((s) => s.includes("login_events"))).toContain("from");
			expect(all.find((s) => s.includes("from \"verifications\"") || s.includes("from `verifications`"))).toMatch(/in \(select/);
			for (const s of all.filter((x) => /(sessions|accounts|users|session_revocations)[`"]?$/.test(x))) expect(s).not.toContain("where");
		}
	});

	it("generates the log ids in the database, per dialect", () => {
		const log = (kind: "sqlite" | "mysql" | "postgres") => sqls(kind, "everyone").find((s) => s.includes("login_events"))!;
		expect(log("mysql")).toContain("uuid()");
		expect(log("postgres")).toContain("gen_random_uuid()");
		expect(log("sqlite")).toContain("randomblob");
		expect(log("postgres")).toContain("cast(");
	});
});

// Last in the file: it removes every user of this file's database.
describe("the bulk wipe (DELETE /api/cli/users) is a delete like any other", () => {
	const wipe = async () => {
		const res = await app.request("/api/cli/users", { method: "DELETE", headers: cliKey }, local);
		expect(res.status).toBe(200);
		return (await res.json()) as { success: boolean; deletedCount: number; remaining?: number };
	};
	const origin0 = { ip: null, userAgent: null, country: null };
	const count = async (table: "users" | "sessions" | "accounts" | "session_revocations") => (await db.selectFrom(table).selectAll().execute()).length;

	it("a batch the database refuses changes nothing, for every user", async () => {
		const u = await newUser();
		const cookie = await signIn(u.email);
		await env.DB.exec("create table if not exists wipe_probe (id integer primary key, user_id text not null references users(id))");
		await env.DB.prepare("insert into wipe_probe (user_id) values (?)").bind(u.id).run(); // no cascade: the users delete, the batch's last statement, is refused
		const state = async () => ({
			users: await count("users"),
			sessions: await count("sessions"),
			accounts: await count("accounts"),
			markers: (await markers()).length,
			log: (await db.selectFrom("login_events").select("id").where("event", "=", "user-deleted").execute()).length,
		});
		const before = await state();
		expect(before.users).toBeGreaterThan(1);

		await expect(deleteAllUsers(db, { actorId: null, origin: origin0 })).rejects.toThrow();
		expect(await state()).toEqual(before);
		expect((await ping(cookie)).status).toBe(200); // the tab still has its session
		const res = await app.request("/api/cli/users", { method: "DELETE", headers: cliKey }, local);
		expect(res.status).toBeGreaterThanOrEqual(500);
		expect(await state()).toEqual(before);
		await env.DB.exec("drop table wipe_probe");
	});

	it("deletes more than four users, a disabled-then-deleted one included, in one call", async () => {
		const cookies: string[] = [];
		const emails: string[] = [];
		for (let i = 0; i < 6; i++) {
			const u = await newUser();
			emails.push(u.email);
			cookies.push(await signIn(u.email));
			await db.insertInto("verifications").values({ id: `wipe-v-${u.id}`, identifier: u.email, value: "x", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).execute();
		}
		const off = await newUser();
		emails.push(off.email);
		const offCookie = await signIn(off.email);
		const disable = await app.request(`/api/cli/users/${encodeURIComponent(off.email)}/enabled`, { method: "PUT", headers: { ...json, ...cliKey }, body: JSON.stringify({ enabled: false }) }, local);
		expect(disable.status).toBe(200);
		expect(await (await ping(offCookie)).json()).toMatchObject({ code: "account_disabled" });
		cookies.push(offCookie);
		await db.insertInto("verifications").values({ id: "wipe-v-other", identifier: "nobody-wipe@example.com", value: "x", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).execute();

		const everyone = await db.selectFrom("users").select("email").execute();
		const before = everyone.length;
		expect(before).toBeGreaterThan(4);
		const loginRowsBefore = (await db.selectFrom("login_events").select("id").where("event", "=", "user-deleted").execute()).length;

		expect(await wipe()).toEqual({ success: true, message: "Deleted all users", deletedCount: before }); // one call, the exact count
		for (const t of ["users", "sessions", "accounts", "session_revocations"] as const) expect(await count(t)).toBe(0);
		expect((await db.selectFrom("verifications").select("identifier").execute()).map((r) => r.identifier)).toEqual(["nobody-wipe@example.com"]); // matching ones gone, an unrelated one kept

		for (const cookie of cookies) await expectDeleted(await ping(cookie));
		const left = await markers();
		for (const cookie of cookies) expect(left).toContain(tokenOf(cookie));
		const rows = await db.selectFrom("login_events").select(["email", "user_id", "actor_id", "id"]).where("event", "=", "user-deleted").execute();
		expect(rows).toHaveLength(loginRowsBefore + before); // one row per user
		for (const { email } of everyone) expect(rows.filter((r) => r.email === email)).toHaveLength(1);
		expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
		const wiped = new Set(everyone.map((u) => u.email));
		expect(rows.filter((r) => wiped.has(r.email)).every((r) => r.actor_id === null && r.user_id !== null)).toBe(true); // no actor for the CLI
	});

	it("answers deletedCount 0 when there is nobody left", async () => {
		expect(await wipe()).toMatchObject({ success: true, deletedCount: 0 });
	});
});
