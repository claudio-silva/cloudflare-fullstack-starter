import type { Kysely } from "kysely";
import type { Database } from "../types/database";
import {
	ACCOUNT_DELETED_CODE,
	ACCOUNT_DELETED_MESSAGE,
	ACCOUNT_DISABLED_CODE,
	ACCOUNT_DISABLED_MESSAGE,
	ACCOUNT_DISABLED_STATUS,
	accountDeletedBody,
	accountDisabledBody,
} from "../../shared/account-status";
import type { AppContext } from "../types/context";
import { fail } from "./errors";
import { endedAccountKind, sessionTokenFromHeaders, type EndedAccountKind } from "./session-revocations";

type Db = Kysely<Database>;

/** A bare response: no `Set-Cookie`, so later requests keep carrying the token. */
const disabledResponse = () => Response.json(accountDisabledBody(), { status: ACCOUNT_DISABLED_STATUS });

/** Same status and shape as the disabled refusal; only the code differs (the client sends it to `?type=1`). */
const deletedResponse = () => Response.json(accountDeletedBody(), { status: ACCOUNT_DISABLED_STATUS });

/**
 * Why the request's cookie token is refused, or null: a live disable marker (its user still
 * disabled) or a live delete marker, in one read, only on failed paths. "disabled" ranks first.
 */
export async function endedAccountOf(headers: Headers, db: Db): Promise<EndedAccountKind | null> {
	const token = sessionTokenFromHeaders(headers);
	return token ? endedAccountKind(db, token) : null;
}

/** The 403 for a token a disable or a delete ended, or null. */
async function endedResponse(headers: Headers, db: Db): Promise<Response | null> {
	const kind = await endedAccountOf(headers, db);
	return kind === "disabled" ? disabledResponse() : kind === "deleted" ? deletedResponse() : null;
}

/**
 * `GET /api/auth/get-session`: Better Auth answers a missing session with 200
 * and a JSON `null`. For a token a disable or delete ended that becomes 403
 * `account_disabled` / `account_deleted`. Other responses pass unchanged.
 */
export async function disabledAwareGetSession(response: Response, headers: Headers, db: Db): Promise<Response> {
	if (response.status !== 200) return response;
	const body: unknown = await response.clone().json().catch(() => undefined);
	if (body !== null) return response;
	return (await endedResponse(headers, db)) ?? response;
}

/**
 * The rest of Better Auth's catch-all (list-sessions, update-user, ...): a 401
 * for a token a disable or delete ended becomes 403 `account_disabled` / `account_deleted`. Other responses,
 * including the sign-out that clears the cookie, pass unchanged.
 */
export async function disabledAwareCatchAll(response: Response, headers: Headers, db: Db): Promise<Response> {
	if (response.status !== 401) return response;
	return (await endedResponse(headers, db)) ?? response;
}

export type LiveSessionDecision<S> = { session: S; denied?: undefined } | { session?: undefined; denied: Response };

const disabledFail = (c: AppContext, log: string) => fail(c, ACCOUNT_DISABLED_STATUS, ACCOUNT_DISABLED_MESSAGE, { code: ACCOUNT_DISABLED_CODE, level: "info", log });
const deletedFail = (c: AppContext, log: string) => fail(c, ACCOUNT_DISABLED_STATUS, ACCOUNT_DELETED_MESSAGE, { code: ACCOUNT_DELETED_CODE, level: "info", log });

/**
 * Decides whether a request may proceed: the live session of an enabled user,
 * or the `denied` response. A missing session is the usual 401 unless its
 * cookie token carries a live disable or delete marker (one read, only then);
 * a session whose user is disabled is 403 `account_disabled`.
 */
export async function denyUnlessLiveSession<S extends { user: unknown }>(c: AppContext, session: S | null, db: Db): Promise<LiveSessionDecision<S>> {
	if (!session) {
		const ended = await endedAccountOf(c.req.raw.headers, db);
		if (ended === "disabled") return { denied: disabledFail(c, "session ended by a disable") };
		if (ended === "deleted") return { denied: deletedFail(c, "session ended by a delete") };
		return {
			denied: fail(c, 401, "Your session has expired. Please sign in again.", { code: "unauthenticated", log: "no valid session" }),
		};
	}
	if ((session.user as { disabled?: unknown }).disabled) return { denied: disabledFail(c, "account disabled") };
	return { session };
}
