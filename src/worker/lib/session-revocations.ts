import { getSessionCookie } from "better-auth/cookies";
import { type CompiledQuery, type Kysely, sql } from "kysely";
import type { Database, Timestamp } from "../types/database";
import { databaseKind, dbBool, dbTime as at, ignoreConflict, type DatabaseKind } from "../db";
import { ACCOUNT_DISABLED_CODE } from "../../shared/account-status";

/**
 * Markers for the sessions that disabling a user ended (migration 0008), so a
 * request still carrying one is answered 403 `account_disabled` instead of a
 * bare 401; and for the sessions that deleting one ended (migration 0009, no
 * foreign key: the user is gone), answered 403 `account_deleted`. A marker is
 * read only when a request has no live session.
 */

type Db = Kysely<Database>;

/**
 * The session token in the request's cookie (`<token>.<signature>`), or null.
 * The signature is not verified: the token is the secret, and a marker only
 * turns a 401 into the 403 `account_disabled`.
 */
export function sessionTokenFromHeaders(headers: Headers): string | null {
	const raw = getSessionCookie(headers);
	if (!raw) return null;
	return raw.split(".")[0] || null;
}

/**
 * The insert that writes the markers for `sessions`, portable: a session that
 * already has a marker is skipped on every dialect. Exported so a test can
 * compile exactly what `markSessionsDisabled` runs.
 */
export function sessionMarkerInsert(db: Db, sessions: { token: string; userId: string; expiresAt: Timestamp }[], now = new Date(), kind?: DatabaseKind) {
	return ignoreConflict(
		db.insertInto("session_revocations").values(sessions.map((s) => ({ token: s.token, user_id: s.userId, reason: ACCOUNT_DISABLED_CODE, expires_at: s.expiresAt, created_at: at(now) }))),
		kind,
	);
}

/**
 * Copies the user's unexpired sessions into markers. Call before the sessions
 * are deleted. Returns how many were copied.
 */
export async function markSessionsDisabled(db: Db, userId: string, now = new Date()): Promise<number> {
	const live = await db.selectFrom("sessions").select(["token", "userId", "expiresAt"]).where("userId", "=", userId).where("expiresAt", ">", at(now)).execute();
	if (live.length === 0) return 0;
	await sessionMarkerInsert(db, live, now).execute();
	return live.length;
}

export async function clearSessionMarkers(db: Db, userId: string): Promise<void> {
	await db.deleteFrom("session_revocations").where("user_id", "=", userId).execute();
}

export async function pruneExpiredSessionMarkers(db: Db, now = new Date()): Promise<number> {
	const result = await db.deleteFrom("session_revocations").where("expires_at", "<=", at(now)).executeTakeFirst();
	return Number(result?.numDeletedRows ?? 0);
}

/**
 * The statements that write a delete's markers, as compiled queries for the
 * delete's one atomic batch (`deleteUser`, lib/users.ts); they are not run on their own.
 *
 * Two sources, before the rows go: the user's unexpired sessions, and (a disabled
 * user has no sessions left, the disable removed them) the unexpired disable
 * markers, which the delete would otherwise drop with the user, leaving the idle
 * tabs of a disabled-then-deleted account a bare 401.
 */
export function deleteMarkerQueries(db: Db, userId: string, now = new Date(), kind?: DatabaseKind): CompiledQuery[] {
	const live = at(now, kind);
	// The insert's `created_at`, a bound value inside INSERT ... SELECT: PostgreSQL types a bare parameter
	// there as text and refuses it for a timestamptz column, so it is cast. No database default
	// supplies it: MySQL rejects `datetime(3) default current_timestamp` (it needs `current_timestamp(3)`),
	// and SQLite's would not write the ISO strings the rest of the tables hold.
	const created = (kind ?? databaseKind) === "postgres" ? sql<Timestamp>`cast(${live} as timestamptz)` : sql<Timestamp>`${live}`;
	const prune = db.deleteFrom("deleted_account_sessions").where("expires_at", "<=", live).compile();
	const fromSessions = ignoreConflict(
		db
			.insertInto("deleted_account_sessions")
			.columns(["token", "expires_at", "created_at"])
			.expression((eb) => eb.selectFrom("sessions").select(["sessions.token", "sessions.expiresAt", created.as("created_at")]).where("sessions.userId", "=", userId).where("sessions.expiresAt", ">", live)),
		kind,
	).compile();
	const fromRevocations = ignoreConflict(
		db
			.insertInto("deleted_account_sessions")
			.columns(["token", "expires_at", "created_at"])
			.expression((eb) =>
				eb
					.selectFrom("session_revocations")
					.select(["session_revocations.token", "session_revocations.expires_at", created.as("created_at")])
					.where("session_revocations.user_id", "=", userId)
					.where("session_revocations.expires_at", ">", live),
			),
		kind,
	).compile();
	return [prune, fromSessions, fromRevocations];
}

export type EndedAccountKind = "disabled" | "deleted";

/**
 * Why `token` is refused, in one read: a live disable marker whose user is still
 * disabled, or a live delete marker. Both can exist for one token (a disabled
 * user later deleted copies its disable markers over); "disabled" ranks first,
 * as when the two were checked in that order.
 */
export async function endedAccountKind(db: Db, token: string, now = new Date()): Promise<EndedAccountKind | null> {
	const live = at(now);
	const disabled = db
		.selectFrom("session_revocations")
		.innerJoin("users", "users.id", "session_revocations.user_id")
		.select([sql<string>`'disabled'`.as("kind"), sql<number>`0`.as("precedence")])
		.where("session_revocations.token", "=", token)
		.where("session_revocations.reason", "=", ACCOUNT_DISABLED_CODE)
		.where("session_revocations.expires_at", ">", live)
		.where("users.disabled", "=", dbBool(true));
	const deleted = db
		.selectFrom("deleted_account_sessions")
		.select([sql<string>`'deleted'`.as("kind"), sql<number>`1`.as("precedence")])
		.where("token", "=", token)
		.where("expires_at", ">", live);
	const row = await db.selectFrom(disabled.unionAll(deleted).as("ended")).select("kind").orderBy("precedence").limit(1).executeTakeFirst();
	return row ? (row.kind as EndedAccountKind) : null;
}

export async function pruneExpiredDeleteMarkers(db: Db, now = new Date()): Promise<number> {
	const result = await db.deleteFrom("deleted_account_sessions").where("expires_at", "<=", at(now)).executeTakeFirst();
	return Number(result?.numDeletedRows ?? 0);
}
