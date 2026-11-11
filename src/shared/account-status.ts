import type { ApiErrorBody } from "./http-contract";

/**
 * Wire contract for "this account was disabled". Every path that acts for a
 * signed-in user (and the sign-in itself) answers HTTP 403 with this body. 403
 * is "known, but refused"; the machine `code` tells refusals apart. 401 keeps
 * meaning "no session, or an expired one".
 */
export const ACCOUNT_DISABLED_CODE = "account_disabled" as const;
export const ACCOUNT_DISABLED_STATUS = 403 as const;
export const ACCOUNT_DISABLED_MESSAGE = "This account has been disabled. Contact an administrator.";

/**
 * The same refusal for an account that was deleted: HTTP 403 with this code, so
 * the client leaves for the account page with `?type=1` ("removed") instead of
 * `?type=0` ("disabled"). The user row is gone, so the server recognises the
 * dead session by a marker (`deleted_account_sessions`, migration 0009).
 */
export const ACCOUNT_DELETED_CODE = "account_deleted" as const;
export const ACCOUNT_DELETED_MESSAGE = "This account has been removed.";

/** The public page a disabled or deleted account is sent to. */
export const ACCOUNT_DISABLED_PATH = "/account-disabled";

/** The account page's `?type`: 0 = disabled, 1 = removed. A missing or unknown value is 0. */
export type AccountEndedType = 0 | 1;
export const ACCOUNT_ENDED_TYPE_DISABLED: AccountEndedType = 0;
export const ACCOUNT_ENDED_TYPE_DELETED: AccountEndedType = 1;

export function parseAccountEndedType(value: string | null | undefined): AccountEndedType {
	return value === "1" ? ACCOUNT_ENDED_TYPE_DELETED : ACCOUNT_ENDED_TYPE_DISABLED;
}

/** The page's address for a disabled (the default) or removed account. */
export function accountEndedPath(type: AccountEndedType = ACCOUNT_ENDED_TYPE_DISABLED): string {
	return `${ACCOUNT_DISABLED_PATH}?type=${type}`;
}

/** Where the social re-login popup lands (client `social-reauth.ts`, `ReauthComplete`; the sign-in guard redirects there). */
export const REAUTH_COMPLETE_PATH = "/auth/reauth-complete";
/** The `error` value on `REAUTH_COMPLETE_PATH` that means "the account is disabled" (not a generic failure). */
export const REAUTH_ACCOUNT_DISABLED_ERROR = "account_disabled";

/** The body every disabled-account refusal carries. */
export function accountDisabledBody(): ApiErrorBody {
	return { error: ACCOUNT_DISABLED_MESSAGE, code: ACCOUNT_DISABLED_CODE, level: "info" };
}

/** True for `{ code: "account_disabled", error: string }`; false for anything else, including null. */
export function isAccountDisabledBody(body: unknown): boolean {
	if (typeof body !== "object" || body === null) return false;
	const b = body as Record<string, unknown>;
	return b.code === ACCOUNT_DISABLED_CODE && typeof b.error === "string";
}

/** The body every deleted-account refusal carries. */
export function accountDeletedBody(): ApiErrorBody {
	return { error: ACCOUNT_DELETED_MESSAGE, code: ACCOUNT_DELETED_CODE, level: "info" };
}

/** True for `{ code: "account_deleted", error: string }`; false for anything else, including null. */
export function isAccountDeletedBody(body: unknown): boolean {
	if (typeof body !== "object" || body === null) return false;
	const b = body as Record<string, unknown>;
	return b.code === ACCOUNT_DELETED_CODE && typeof b.error === "string";
}
