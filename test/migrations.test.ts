import { env } from "cloudflare:workers";
import { sql, Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { describeSchema } from "../src/worker/db/backup";
import { createDb } from "../src/worker/db";
import { migrateDatabase } from "../src/worker/db/migrations";
import { createMigrations } from "../src/worker/db/migrations";
import { defineCrossDbSuite } from "./support/cross-db-suite";

// D1 binding used for isolated migration runs (the default DB already has migrations applied by the test setup).
const bindings = [(env as any).DB2, (env as any).DB3] as D1Database[]; // eslint-disable-line @typescript-eslint/no-explicit-any
let next = 0;

async function freshD1() {
	// createDb, the factory the app uses: runAtomically finds the D1 binding through it.
	const db = createDb({ DB: bindings[next++ % 2] }) as unknown as Kysely<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
	// Children first, so foreign keys never block a drop.
	for (const table of (await describeSchema(db, "sqlite")).reverse()) await sql.raw(`drop table if exists "${table.name}"`).execute(db);
	for (const name of ["kysely_migration", "kysely_migration_lock", "d1_migrations"]) await sql.raw(`drop table if exists "${name}"`).execute(db);
	return db;
}

defineCrossDbSuite("Cloudflare D1", "sqlite", freshD1);

describe("D1 specifics", () => {
	it("adopts databases tracked by the legacy `wrangler d1 migrations` table", async () => {
		const db = await freshD1();
		const migrations = createMigrations("sqlite");
		// Simulate an old install that had applied only the first two legacy migrations: run every
		// migration adopted under those names (a project may add its own), then record the legacy names.
		const legacyFiles = ["0001_initial_schema", "0002_add_role"];
		const adopted = Object.keys(migrations).sort().filter((n) => legacyFiles.includes(migrations[n].legacyName ?? ""));
		for (const name of adopted) await migrations[name].up(db);
		await sql`create table d1_migrations (id integer primary key autoincrement, name text unique, applied_at text default current_timestamp)`.execute(db);
		await sql`insert into d1_migrations (name) values ('0001_initial_schema.sql'), ('0002_add_role.sql')`.execute(db);

		const result = await migrateDatabase(db, { kind: "sqlite" });
		expect(result.mode).toBe("adopted-legacy");
		// Everything the legacy tracker did not know about, not just the next one.
		expect(result.applied).toEqual(Object.keys(migrations).sort().filter((n) => !adopted.includes(n)));
	});

	it("refuses to guess when a legacy tracker matches no known migration", async () => {
		const db = await freshD1();
		await sql`create table d1_migrations (id integer primary key autoincrement, name text unique, applied_at text default current_timestamp)`.execute(db);
		await sql`insert into d1_migrations (name) values ('0001_something_unknown.sql')`.execute(db);
		await expect(migrateDatabase(db, { kind: "sqlite" })).rejects.toThrow(/legacy d1_migrations table/);
	});

	it("D1 does not support transactions (documented limitation; starter code does not use them)", async () => {
		const db = await freshD1();
		await expect(db.transaction().execute(async () => undefined)).rejects.toThrow(/Transactions are not supported/);
	});
});
