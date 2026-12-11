import type { Kysely } from "kysely";
import { columnTypes } from "../columns";
import { ensureTable } from "../ensure";
import type { MigrationFactory } from "../types";

/**
 * Markers for the sessions that deleting a user ended.
 *
 * Deleting removes the user row and, with it, every session: the server can no
 * longer tell "deleted" from "expired". Each unexpired session's token is kept
 * here until it would have expired, so a request still carrying it is answered
 * 403 `account_deleted` instead of a bare 401 (lib/session-revocations.ts).
 * Read only when a request has no live session.
 *
 * Deliberately no foreign key to `users`: the user row is gone (a hard delete)
 * and the marker must outlive it. A new table: purely additive.
 */
export const deletedAccountSessions: MigrationFactory = (kind) => {
	const t = columnTypes(kind);
	return {
		compatibility: "expand",
		async up(db: Kysely<unknown>) {
			await ensureTable(db, kind, "deleted_account_sessions", (table) =>
				table
					.addColumn("token", t.id, (c) => c.primaryKey())
					.addColumn("expires_at", t.timestamp, (c) => c.notNull())
					// Informational only; written with the marker (no database default: MySQL rejects datetime(3) with a bare current_timestamp).
					.addColumn("created_at", t.timestamp, (c) => c.notNull()),
			);
		},
	};
};
