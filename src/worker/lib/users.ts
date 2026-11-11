import bcrypt from "bcryptjs";
import type { CompiledQuery, Kysely, Selectable } from "kysely";
import type { Database } from "../types/database";
import { databaseKind, dbBool, dbNow, runAtomically, type DatabaseKind } from "../db";
import { allUsersDeletedQuery, recordSessionEnds, sessionsOf, userDeletedQuery, type RequestOrigin } from "./login-log";
import { deleteMarkerQueries } from "./session-revocations";
import { ROLES, hasRole, type Role } from "../../shared/roles";

/**
 * User writes shared by the auth CLI (routes/cli.ts), the profile page and
 * any user management (such as the example admin area). Better Auth owns sign-up and sign-in;
 * these cover what it leaves to an administrator.
 */

type Db = Kysely<Database>;

/** Roles that may open the admin area. */
const ADMIN_ROLES = ROLES.filter((role) => hasRole(role, "admin"));

/** Creates a user who signs in with email and password. Returns the new id. */
export async function createPasswordUser(
	db: Db,
	input: { email: string; password: string; name?: string | null; role?: Role; emailVerified?: boolean; disabled?: boolean },
): Promise<string> {
	const now = dbNow();
	const userId = crypto.randomUUID();
	await db
		.insertInto("users")
		.values({
			id: userId,
			email: input.email,
			name: input.name || null,
			image: null,
			emailVerified: dbBool(input.emailVerified ?? true),
			createdAt: now,
			updatedAt: now,
			role: input.role ?? "user",
			disabled: dbBool(input.disabled ?? false),
		})
		.execute();
	await setPassword(db, { id: userId, email: input.email }, input.password);
	return userId;
}

/**
 * Sets the user's password, creating the credential account when the user had
 * none (signed up with Google, say), so they can then sign in with it too.
 */
export async function setPassword(db: Db, user: { id: string; email: string }, password: string): Promise<void> {
	const hashed = await bcrypt.hash(password, 10);
	const now = dbNow();
	const existing = await db
		.selectFrom("accounts")
		.where("userId", "=", user.id)
		.where("providerId", "=", "credential")
		.select("accountId")
		.executeTakeFirst();
	if (existing) {
		await db
			.updateTable("accounts")
			.set({ password: hashed, updatedAt: now })
			.where("userId", "=", user.id)
			.where("providerId", "=", "credential")
			.execute();
		return;
	}
	await db
		.insertInto("accounts")
		.values({
			// For a password account Better Auth stores the user's own id as accountId,
			// and looks the credential up by it: any other value and the user exists
			// but can never sign in.
			accountId: user.id,
			id: crypto.randomUUID(),
			userId: user.id,
			providerId: "credential",
			provider: "credential",
			providerAccountId: user.email,
			password: hashed,
			refreshToken: null,
			accessToken: null,
			accessTokenExpiresAt: null,
			scope: null,
			createdAt: now,
			updatedAt: now,
		})
		.execute();
}

/** Whose rows a delete removes: one user, or "everyone" (the bulk wipe). */
export type DeleteScope = { id: string; email: string } | "everyone";

/**
 * The statements of a delete, in order, as compiled queries for one atomic batch (`runAtomically`).
 * The one builder behind `deleteUser` and `deleteAllUsers`, so the two cannot drift: the scope only
 * changes which rows each statement selects.
 *
 *  1. prune the expired delete markers, then write a marker per unexpired session and per unexpired
 *     disable marker (`deleteMarkerQueries`, lib/session-revocations.ts);
 *  2. record the deletion in the sign-in log: `userDeletedQuery` for one user, `allUsersDeletedQuery`
 *     (one `INSERT ... SELECT`, a row per user) for everyone;
 *  3. delete the sessions, disable markers, verifications (by the user's email; for everyone, those of any
 *     user's email), accounts, and the users.
 *
 * Markers and log rows come first: they read the rows the later statements delete.
 */
export function deleteUsersQueries(
	db: Db,
	scope: DeleteScope,
	by?: { actorId: string | null; origin: RequestOrigin },
	now = new Date(),
	kind: DatabaseKind = databaseKind,
): CompiledQuery[] {
	if (scope === "everyone") {
		return [
			...deleteMarkerQueries(db, null, now, kind),
			allUsersDeletedQuery(db, by?.actorId ?? null, by?.origin, now, kind),
			db.deleteFrom("sessions").compile(),
			db.deleteFrom("session_revocations").compile(),
			db.deleteFrom("verifications").where("identifier", "in", (eb) => eb.selectFrom("users").select("users.email")).compile(),
			db.deleteFrom("accounts").compile(),
			db.deleteFrom("users").compile(),
		];
	}
	return [
		...deleteMarkerQueries(db, scope.id, now, kind),
		userDeletedQuery(db, scope, by?.actorId ?? null, by?.origin),
		db.deleteFrom("sessions").where("userId", "=", scope.id).compile(),
		db.deleteFrom("session_revocations").where("user_id", "=", scope.id).compile(),
		db.deleteFrom("verifications").where("identifier", "=", scope.email).compile(),
		db.deleteFrom("accounts").where("userId", "=", scope.id).compile(),
		db.deleteFrom("users").where("id", "=", scope.id).compile(),
	];
}

/**
 * Deletes the user with everything that refers to them, in one atomic batch
 * (`runAtomically`): if any statement is refused, nothing was changed, so a failed delete
 * never leaves a user without an account, or a record of a delete that did not happen.
 *
 * The batch (`deleteUsersQueries`): prunes expired delete markers; writes a marker per unexpired session
 * (and per unexpired disable marker, for a user who was disabled first), so the deleted user's
 * open tabs are told 403 `account_deleted` rather than a bare 401 (lib/session-revocations.ts);
 * records the deletion in the sign-in log (their history and totals stay); then deletes the sessions,
 * disable markers, verifications, accounts and the user. `by` is who asked (the user themselves, an
 * admin; no actor for the CLI) and from where.
 *
 * Every delete path (admin area, CLI, the profile page) goes through here.
 */
export async function deleteUser(db: Db, user: { id: string; email: string }, by?: { actorId: string | null; origin: RequestOrigin }): Promise<void> {
	await runAtomically(db, deleteUsersQueries(db, user, by));
}

/**
 * Deletes every user, exactly as `deleteUser` deletes one (same statements, `deleteUsersQueries`), but set-based:
 * one batch for all of them, whatever their number, atomic like the single delete. Returns how many users there were
 * just before the batch. (D1 counts a batch as one query, so there is no per-call cap.)
 */
export async function deleteAllUsers(db: Db, by?: { actorId: string | null; origin: RequestOrigin }): Promise<number> {
	const row = await db.selectFrom("users").select((eb) => eb.fn.countAll<number | string>().as("n")).executeTakeFirst();
	await runAtomically(db, deleteUsersQueries(db, "everyone", by));
	return Number(row?.n ?? 0);
}

/**
 * Signs the user out everywhere, recording each session as revoked (by `actorId`,
 * when it is someone else). `except` keeps one session: "sign out of every other device".
 * Returns how many sessions ended.
 */
export async function revokeSessions(db: Db, userId: string, actorId?: string | null, except?: string | null): Promise<number> {
	const sessions = (await sessionsOf(db, userId)).filter((s) => s.id !== except);
	if (sessions.length === 0) return 0;
	let ending = db.deleteFrom("sessions").where("userId", "=", userId);
	if (except) ending = ending.where("id", "!=", except);
	await ending.execute();
	await recordSessionEnds(db, sessions, "session-revoked", actorId);
	return sessions.length;
}

/**
 * Ends one session of the user, recorded as revoked (by `actorId`, when it is
 * someone else). False when the user has no such session: someone else's id
 * must not delete anything.
 */
export async function revokeSession(db: Db, userId: string, sessionId: string, actorId?: string | null): Promise<boolean> {
	const session = (await sessionsOf(db, userId)).find((s) => s.id === sessionId);
	if (!session) return false;
	await db.deleteFrom("sessions").where("userId", "=", userId).where("id", "=", sessionId).execute();
	await recordSessionEnds(db, [session], "session-revoked", actorId);
	return true;
}

const seconds = (from: Date | string, to: Date | string | number) => Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 1000));

/** D1 binds at most 100 parameters per query: ids go in batches. */
async function inBatches<T>(ids: string[], read: (batch: string[]) => Promise<T[]>): Promise<T[]> {
	const rows: T[] = [];
	for (let i = 0; i < ids.length; i += 50) rows.push(...(await read(ids.slice(i, i + 50))));
	return rows;
}

/**
 * For each user with live sessions: seconds since the most recent was last
 * used, and how long the open ones have lasted so far (to their last use).
 */
export async function liveSessionsFor(db: Db, ids: string[]): Promise<Map<string, { idle: number; seconds: number }>> {
	const live = new Map<string, { idle: number; seconds: number }>();
	const now = Date.now();
	const sessions = await inBatches(ids, (batch) =>
		db.selectFrom("sessions").select(["userId", "createdAt", "updatedAt", "expiresAt"]).where("userId", "in", batch).execute(),
	);
	for (const s of sessions) {
		if (new Date(s.expiresAt).getTime() <= now) continue;
		const known = live.get(s.userId);
		const idle = seconds(s.updatedAt, now);
		live.set(s.userId, { idle: Math.min(idle, known?.idle ?? Infinity), seconds: (known?.seconds ?? 0) + seconds(s.createdAt, s.updatedAt) });
	}
	return live;
}

/** The users' running totals (`user_stats`); a user who never signed in has no row. */
export async function statsFor(db: Db, ids: string[]): Promise<Map<string, Selectable<Database["user_stats"]>>> {
	const rows = await inBatches(ids, (batch) => db.selectFrom("user_stats").selectAll().where("user_id", "in", batch).execute());
	return new Map(rows.map((r) => [r.user_id, r]));
}

/**
 * Whether giving `user` the role `newRole` (or deleting them, with `null`)
 * would leave nobody who can open the admin area.
 */
export async function wouldRemoveLastAdmin(db: Db, user: { role: string }, newRole: string | null): Promise<boolean> {
	if (!hasRole(user.role, "admin") || (newRole !== null && hasRole(newRole, "admin"))) return false;
	const admins = await db
		.selectFrom("users")
		.where("role", "in", ADMIN_ROLES)
		.select((eb) => eb.fn.count<number>("id").as("c"))
		.executeTakeFirst();
	return Number(admins?.c ?? 0) <= 1;
}
