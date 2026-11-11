import { betterAuth } from "better-auth";
import { sql, type Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { dbBool, dbNow, dbTime, ignoreConflict, runAtomically, toIso, type DatabaseKind } from "../../src/worker/db";
import { clearTable, describeSchema, exportRows, finishTable, importRows, type EncodedRow } from "../../src/worker/db/backup";
import { createMigrations, migrateDatabase } from "../../src/worker/db/migrations";
import { deleteMarkerQueries } from "../../src/worker/lib/session-revocations";
import { deleteUsersQueries } from "../../src/worker/lib/users";
import type { Database } from "../../src/worker/types/database";
import { createProjectTables } from "./project-tables";
import { schemaSnapshot } from "./schema-snapshot";
import { schemaStructure } from "./schema-structure";

type AnyDb = Kysely<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * The same behavioural suite runs against every supported database (D1/SQLite, PostgreSQL, MySQL).
 * `fresh()` must return a brand-new, empty database each time it is called.
 */
export function defineCrossDbSuite(label: string, kind: DatabaseKind, fresh: () => Promise<AnyDb>) {
	describe(`${label} (${kind})`, () => {
		it("baseline and incremental migrations produce the same schema", async () => {
			const a = await fresh();
			const b = await fresh();
			expect((await migrateDatabase(a, { kind })).mode).toBe("baseline");
			expect((await migrateDatabase(b, { kind, forceIncremental: true })).mode).toBe("incremental");
			expect(await schemaSnapshot(a)).toEqual(await schemaSnapshot(b));
			// Types, defaults, indexes and foreign keys too: a baseline that only matches on columns is not a mirror.
			expect(await schemaStructure(a, kind)).toEqual(await schemaStructure(b, kind));
			expect((await schemaSnapshot(a)).map((t) => t.table)).toEqual(expect.arrayContaining(["accounts", "login_events", "sessions", "users", "verifications"]));
		});

		it("the drift check sees an index or a foreign key one side lacks", async () => {
			const a = await fresh();
			const b = await fresh();
			await migrateDatabase(a, { kind });
			await migrateDatabase(b, { kind });
			const before = await schemaStructure(a, kind);
			expect(before.find((t) => t.table === "sessions")?.foreignKeys).toHaveLength(1);
			await b.schema.createIndex("drift_probe_idx").on("users").column("name").execute();
			expect(await schemaStructure(b, kind)).not.toEqual(before);
		});

		it("is idempotent and records the squashed migrations", async () => {
			const db = await fresh();
			await migrateDatabase(db, { kind });
			expect((await migrateDatabase(db, { kind })).applied).toEqual([]);
			const rows = await db.selectFrom("kysely_migration").select("name").orderBy("name").execute();
			expect(rows.map((r: { name: string }) => r.name)).toEqual(Object.keys(createMigrations(kind)).sort());
		});

		it("supports the portable query subset the app uses", async () => {
			const db = (await fresh()) as Kysely<Database>;
			await migrateDatabase(db, { kind });
			const now = dbNow(kind);
			await db
				.insertInto("users")
				.values({ id: "u1", email: "MixedCase@example.com", name: "Mixed", createdAt: now, updatedAt: now, emailVerified: dbBool(true, kind) })
				.execute();

			const found = await db
				.selectFrom("users")
				.selectAll()
				.where((eb) => eb(sql`lower(${eb.ref("email")})`, "like", "%mixedcase%"))
				.execute();
			expect(found).toHaveLength(1);
			expect(found[0].role).toBe("user");
			expect(Boolean(found[0].emailVerified)).toBe(true);
			expect(toIso(found[0].createdAt)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
			expect(Math.abs(new Date(found[0].createdAt).getTime() - (now instanceof Date ? now.getTime() : Date.parse(now)))).toBeLessThan(2000);

			// Idempotent seed pattern
			const seed = () =>
				ignoreConflict(
					db.insertInto("users").values({ id: "seed-admin", email: "admin@example.com", role: "admin", createdAt: now, updatedAt: now }),
					kind,
				).execute();
			await seed();
			await seed();
			const count = await db.selectFrom("users").select(sql<number>`count(*)`.as("n")).where("id", "=", "seed-admin").executeTakeFirstOrThrow();
			expect(Number(count.n)).toBe(1);
		});

		it("backs up and restores the whole database, including project tables and every value type", async () => {
			const db = (await fresh()) as AnyDb;
			await migrateDatabase(db, { kind });
			await createProjectTables(db, kind);

			const now = dbNow(kind);
			await db.insertInto("users").values({ id: "u1", email: "a@example.com", name: "A", createdAt: now, updatedAt: now, emailVerified: dbBool(true, kind) }).execute();
			await db.insertInto("sessions").values({ id: "s1", userId: "u1", token: "tok", expiresAt: now, createdAt: now, updatedAt: now }).execute();
			await db.insertInto("z_parent").values({ title: "first" }).execute();
			await db.insertInto("z_parent").values({ title: "second" }).execute();
			await db
				.insertInto("a_child")
				.values({
					parent_id: 1,
					note: "it's \"quoted\"\nnew line ✓",
					done: dbBool(true, kind),
					stamp: now,
					payload: kind === "postgres" ? Buffer.from([0, 1, 254, 255]) : kind === "mysql" ? Buffer.from([0, 1, 254, 255]) : new Uint8Array([0, 1, 254, 255]),
					big: "9007199254740993",
					meta: JSON.stringify({ tags: ["a", "b"], n: 1 }),
					nothing: null,
				})
				.execute();

			const read = async () => ({
				users: await db.selectFrom("users").selectAll().orderBy("id").execute(),
				sessions: await db.selectFrom("sessions").selectAll().orderBy("id").execute(),
				z_parent: await db.selectFrom("z_parent").selectAll().orderBy("id").execute(),
				a_child: await db.selectFrom("a_child").selectAll().orderBy("id").execute(),
			});
			const before = await read();

			const schema = await describeSchema(db, kind);
			const names = schema.map((t) => t.name);
			expect(names).toEqual(expect.arrayContaining(["users", "sessions", "z_parent", "a_child"]));
			expect(names).not.toContain("kysely_migration");
			// Parents come before the tables that reference them, whatever the alphabet says.
			expect(names.indexOf("z_parent")).toBeLessThan(names.indexOf("a_child"));
			expect(names.indexOf("users")).toBeLessThan(names.indexOf("sessions"));
			expect(schema.find((t) => t.name === "z_parent")?.primaryKey).toEqual(["id"]);

			// Export through JSON, as the CLI does, paging two rows at a time.
			const dump = new Map<string, EncodedRow[]>();
			for (const table of schema) {
				const rows: EncodedRow[] = [];
				for (let offset = 0; ; offset += 2) {
					const page = JSON.parse(JSON.stringify(await exportRows(db, table, offset, 2))) as EncodedRow[];
					rows.push(...page);
					if (page.length < 2) break;
				}
				dump.set(table.name, rows);
			}
			expect(dump.get("z_parent")).toHaveLength(2);

			// Wipe, then restore in dependency order.
			for (const table of [...schema].reverse()) await clearTable(db, table);
			expect((await read()).z_parent).toHaveLength(0);
			for (const table of schema) {
				const rows = dump.get(table.name)!;
				await importRows(db, kind, table, rows);
				expect((await finishTable(db, kind, table)).rowCount).toBe(rows.length);
			}
			expect(await read()).toEqual(before);

			// Generated ids continue after the restored ones (PostgreSQL sequences are moved past them).
			await db.insertInto("z_parent").values({ title: "third" }).execute();
			expect((await db.selectFrom("z_parent").select("id").orderBy("id").execute()).map((r) => Number(r.id))).toEqual([1, 2, 3]);
		});

		it("writes the delete markers (INSERT ... SELECT, ignoring a token already marked) and rolls the batch back as one", async () => {
			const db = (await fresh()) as Kysely<Database>;
			await migrateDatabase(db, { kind });
			const now = dbNow(kind);
			const later = dbTime(new Date(Date.now() + 3_600_000), kind);
			const earlier = dbTime(new Date(Date.now() - 3_600_000), kind);
			await db.insertInto("users").values({ id: "u1", email: "a@example.com", name: "A", createdAt: now, updatedAt: now }).execute();
			await db
				.insertInto("sessions")
				.values([
					{ id: "s1", userId: "u1", token: "live-tok", expiresAt: later, createdAt: now, updatedAt: now },
					{ id: "s2", userId: "u1", token: "dead-tok", expiresAt: earlier, createdAt: now, updatedAt: now },
				])
				.execute();
			await db.insertInto("session_revocations").values({ token: "disabled-tok", user_id: "u1", reason: "account_disabled", expires_at: later, created_at: now }).execute();
			await db.insertInto("deleted_account_sessions").values({ token: "live-tok", expires_at: later, created_at: now }).execute(); // already marked: must not fail the batch
			await db.insertInto("deleted_account_sessions").values({ token: "stale-tok", expires_at: earlier, created_at: now }).execute();
			const tokens = async () => (await db.selectFrom("deleted_account_sessions").select("token").orderBy("token").execute()).map((r) => r.token);

			// A failing last statement: nothing before it may stick (the users insert repeats an id).
			const fails = db.insertInto("users").values({ id: "u1", email: "dup@example.com", name: "D", createdAt: now, updatedAt: now }).compile();
			await expect(runAtomically(db, [...deleteMarkerQueries(db, "u1", new Date(), kind), fails], kind)).rejects.toThrow();
			expect(await tokens()).toEqual(["live-tok", "stale-tok"]);

			await runAtomically(db, deleteMarkerQueries(db, "u1", new Date(), kind), kind);
			// live session and the live disable marker are copied; the expired session is not; the stale marker is pruned.
			expect(await tokens()).toEqual(["disabled-tok", "live-tok"]);
		});

		it("wipes every user in one batch: markers and log rows by INSERT ... SELECT, ids generated by the database, all or nothing", async () => {
			const db = (await fresh()) as Kysely<Database>;
			await migrateDatabase(db, { kind });
			const now = dbNow(kind);
			const later = dbTime(new Date(Date.now() + 3_600_000), kind);
			const earlier = dbTime(new Date(Date.now() - 3_600_000), kind);
			const ids = ["u1", "u2", "u3"];
			await db.insertInto("users").values(ids.map((id) => ({ id, email: `${id}@example.com`, name: id, createdAt: now, updatedAt: now }))).execute();
			await db
				.insertInto("sessions")
				.values([
					{ id: "s1", userId: "u1", token: "live-1", expiresAt: later, createdAt: now, updatedAt: now },
					{ id: "s2", userId: "u2", token: "live-2", expiresAt: later, createdAt: now, updatedAt: now },
					{ id: "s3", userId: "u2", token: "dead-2", expiresAt: earlier, createdAt: now, updatedAt: now },
				])
				.execute();
			await db.insertInto("session_revocations").values({ token: "disabled-3", user_id: "u3", reason: "account_disabled", expires_at: later, created_at: now }).execute();
			await db.insertInto("verifications").values([{ id: "v1", identifier: "u1@example.com", value: "x", expiresAt: later, createdAt: now, updatedAt: now }, { id: "v2", identifier: "nobody@example.com", value: "x", expiresAt: later, createdAt: now, updatedAt: now }]).execute();
			await db.insertInto("deleted_account_sessions").values({ token: "stale", expires_at: earlier, created_at: now }).execute();
			const count = async (table: "users" | "sessions" | "session_revocations" | "verifications" | "accounts") => (await db.selectFrom(table).selectAll().execute()).length;
			const tokens = async () => (await db.selectFrom("deleted_account_sessions").select("token").orderBy("token").execute()).map((r) => r.token);
			const origin = { ip: "203.0.113.9", userAgent: "cli", country: null };
			const batch = () => deleteUsersQueries(db, "everyone", { actorId: null, origin }, new Date(), kind);

			// A failing last statement, after the users are gone: nothing before it may stick.
			const fails = sql`insert into no_such_table values (1)`.compile(db);
			await expect(runAtomically(db, [...batch(), fails], kind)).rejects.toThrow();
			expect(await count("users")).toBe(3);
			expect(await count("sessions")).toBe(3);
			expect(await tokens()).toEqual(["stale"]);
			expect(await db.selectFrom("login_events").select("id").execute()).toEqual([]);

			await runAtomically(db, batch(), kind);
			for (const table of ["users", "sessions", "session_revocations", "accounts"] as const) expect(await count(table)).toBe(0);
			expect((await db.selectFrom("verifications").select("identifier").execute()).map((r) => r.identifier)).toEqual(["nobody@example.com"]); // only the users' own
			expect(await tokens()).toEqual(["disabled-3", "live-1", "live-2"]);
			const log = await db.selectFrom("login_events").selectAll().orderBy("user_id").execute();
			expect(log.map((r) => [r.user_id, r.email, r.event])).toEqual(ids.map((id) => [id, `${id}@example.com`, "user-deleted"]));
			expect(new Set(log.map((r) => r.id)).size).toBe(3); // a distinct id per row
			for (const r of log) {
				expect(r.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
				expect(Boolean(r.success)).toBe(true);
				expect([r.ip, r.user_agent, r.country, r.actor_id, r.method, r.session_id, r.duration_seconds]).toEqual(["203.0.113.9", "cli", null, null, null, null, null]);
				expect(toIso(r.created_at)).toMatch(/^\d{4}-/);
			}
		});

		it("refuses to restore rows for columns the database does not have", async () => {
			const db = (await fresh()) as AnyDb;
			await migrateDatabase(db, { kind });
			const users = (await describeSchema(db, kind)).find((t) => t.name === "users")!;
			await expect(importRows(db, kind, users, [{ id: "x", nope: 1 }])).rejects.toThrow(/does not exist/);
		});

		it("runs Better Auth sign-up and sign-in", async () => {
			const db = await fresh();
			await migrateDatabase(db, { kind });
			const auth = betterAuth({
				secret: "cross-db-test-secret-cross-db-test-secret",
				baseURL: "http://localhost:5173",
				database: { db, type: kind },
				user: { modelName: "users" },
				session: { modelName: "sessions" },
				account: { modelName: "accounts" },
				verification: { modelName: "verifications" },
				emailAndPassword: { enabled: true },
			});
			const up = await auth.api.signUpEmail({ body: { email: "ba@example.com", password: "password-123!", name: "BA" } });
			expect(up.user.email).toBe("ba@example.com");
			const inn = await auth.api.signInEmail({ body: { email: "ba@example.com", password: "password-123!" } });
			expect(inn.token).toBeTruthy();
			const row = await db.selectFrom("users").select(["createdAt", "emailVerified"]).where("email", "=", "ba@example.com").executeTakeFirstOrThrow();
			expect(toIso(row.createdAt)).toMatch(/^\d{4}-/);
			expect(Boolean(row.emailVerified)).toBe(false);
		});
	});
}
