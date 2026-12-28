# Upgrading & Release Log

> **Audience: AI coding agents (and humans) upgrading a project built on this starter.** This log lists only what can **break** an older install when moving to a newer starter version, and the order in which to apply it. Routine dependency bumps are not listed unless they forced a code or schema change.

## How to upgrade (agent procedure)

1. **Find the current version.** Read `starter.version` in the project's `package.json`. If it is missing, the project is *unversioned*: use [Unversioned installs](#unversioned-installs-before-100) to find its baseline.
2. **Find the target.** Latest release tag of the starter (`git ls-remote --tags https://github.com/claudio-silva/cloudflare-fullstack-starter` or the GitHub releases page). Do not upgrade to an arbitrary `main` commit unless asked.
3. **Clone the starter with history and tags** into a temporary directory *outside* the project (`git clone https://github.com/claudio-silva/cloudflare-fullstack-starter /tmp/starter-upstream`). Treat it as read-only reference material.
4. **Read every entry below** between the current (exclusive) and target (inclusive) versions. Plan the stages first; tell the user the plan.
5. **Work on a new git branch** with a clean tree. Never upgrade on top of uncommitted work.
6. **Upgrade in stages**, one log entry at a time (and, within an entry, in the order of its *Required actions*). After each stage run the verification commands and commit. Stop and report if a stage cannot be made green; do not skip ahead.
7. **Apply the starter's own change, not a copy of its files.** For each stage, take the diff between the two starter tags and apply it with a three-way merge so project changes are preserved:
   ```bash
   cd /tmp/starter-upstream
   git diff v<from> v<to> -- . ':!package-lock.json' ':!skills' ':!.claude-plugin' ':!src/react-app/assets/demo-brand' > /tmp/starter-<from>-<to>.patch
   cd <project> && git apply --3way /tmp/starter-<from>-<to>.patch   # resolve conflicts by hand
   ```
   Then regenerate the lockfile with the project's package manager.
8. **Respect ownership** (table below). Starter-owned files can be taken as-is unless the project customised them; project-owned files must only be merged.
9. **Finish:** set `starter.version` in `package.json` to the target version, run the full verification, summarise what changed and any manual follow-ups (secrets to set, remote migrations to run).

### File ownership

| Kind | Files | Rule |
|---|---|---|
| Starter-owned | `bin/`, `src/cli/`, `src/shared/app-version.ts`, `src/shared/build-globals.d.ts`, `src/worker/adapters/`, `src/worker/middleware/`, `src/worker/utils/`, `src/worker/db/index.ts`, `src/worker/db/d1-dialect.ts`, `src/worker/db/backup.ts`, `src/worker/db/migrations/{migrate,columns,types}.ts`, `test/support/`, `templates/website/`, `vitest.config.ts`, `playwright.config.ts`, `.github/workflows/ci.yml`, `docs/` | Take upstream changes; re-apply local edits if any |
| Shared (merge carefully) | `src/worker/db/migrations/{baseline,index}.ts`, `src/worker/db/migrations/incremental/`, `src/worker/db/seeds/`, `package.json`, `vite.config.ts`, `wrangler.toml`, `src/worker/index.ts`, `src/react-app/App.tsx`, `src/worker/types/*`, `AGENTS.md`, `README.md`, `docs/DEPENDENCIES.md` (its *Project choices* section is the project's) | Three-way merge, never overwrite |
| Project-owned | `src/react-app/components/ui/` (from 3.3.0; before that, starter-owned), `src/config.ts` values, `env/*.template` values, `.env.*`, `website.config.ts` and the website folder it names (`website/`) once scaffolded, `migrations/` already applied, `seeds/`, all project pages/routes/components | Never overwrite; only add what a log entry requires |

### Rules for database migrations

- **Never edit or rename a migration that has been applied anywhere.** Upgrade by *adding* the starter's new migration files.
- If the project already has its own migration with the same number, give the *new* starter migration the next free number, and keep its `legacyName`/squash mapping consistent in `baseline.ts`.
- Apply new migrations to every environment (`db:migrate:preview:safe`, then `db:migrate:production:safe`) right after deploying code that needs them; write migrations additively so the previous code keeps working in between.

### Standard verification (run after every stage)

```bash
npm install            # or pnpm install
npm run lint && npx tsc -b
npm test               # from 2.0.0 on
npm run build
npm run db:migrate     # local
npm run test:e2e       # from 2.0.0 on, optional
```

---

## 3.13.0 — 2026-12-28

A new project can be put online with no domain and no `CLI_API_KEY`, and a dev server left running no longer fills the disk or the memory. Dependencies with known vulnerabilities are updated.

### Security: update these dependencies

`npm audit` reports nothing after this release. A project that takes nothing else from it should still raise these:

| Package | From | Fixes |
|---|---|---|
| `vite` | 8.4.6 | Remote code execution through a dev server exposed to the network (critical; fixed in 8.3.7). `npm run dev:tailnet` exposes it to your tailnet |
| `hono` | 4.13.28 | Middleware skipped for some routes and paths, form validation skipped for some multipart requests, and others (fixed in 4.13.16 and 4.13.26) |
| `better-auth` | 1.7.32 | Phone numbers claimed before they are verified (fixed in 1.7.16). The starter does not use that plugin; a project may |
| `mysql2` | 3.27.0 | SQL injection under `NO_BACKSLASH_ESCAPES` (fixed in 3.25.0). Tests only in the starter; a runtime dependency in a project on MySQL |
| `eslint`, `typescript-eslint`, `wrangler`, `@cloudflare/vite-plugin`, `@cloudflare/vitest-plugin` | 10.17.0, 8.77.0, 4.176.1, 1.72.4, 1.13.2 | They bring the fixed `cross-spawn` (critical, Windows), `ws`, `minimatch` and `semver` |

### Behaviour changes

No API or schema change, and no migration. These defaults are different:

- **Local request tracing is off.** `X_LOCAL_OBSERVABILITY=true npm run dev` turns it on. Traces older than `LOCAL_TRACE_RETENTION_HOURS` (24) are deleted when the dev server starts; `0` keeps them.
- **The dev server has a 512 MB heap ceiling** (`DEV_HEAP_MB`, `0` for Node's default) **and stops after 2 hours without a request** (`DEV_IDLE_SHUTDOWN_HOURS`, `0` for never). A project whose dev server needs more memory raises the first.
- **`.env` files have one reader** (`src/cli/utils/env-file.ts`), where three disagreed. When a key is repeated the **last** line wins: the CLI used to take the first, so a `CLI_API_KEY` appended below the template's empty line was ignored. An unquoted ` #` starts a comment in every script: a secret that contains one needs quotes.
- **`sync-secrets --to-file` no longer records the secrets as sent**, since the deploy that uploads them may still fail. The deploy after a first one sends them once more.

### What it adds

1. **Deploying with no domain.** The first `deploy:preview` or `deploy:production` from a machine fills in what `.env.<env>` lacks (secrets, the D1 database, the `workers.dev` URL) and stops before deploying if it cannot (`bin/lib/prepare-env.ts`, shared with `setup:ci`). `npm run init` takes `none` as a domain. See `docs/DEPLOYMENT.md`, *Without a domain*.
2. **Deploying with no `CLI_API_KEY`.** When the Worker accepts none, the deploy creates a `DEPLOY_KEY` for that run (`bin/lib/deploy-key.ts`), which opens only the migration endpoints, the backup reads and the failure report (`src/worker/lib/cli-key.ts`). Before, a Worker that existed without the key could not be deployed to again. The CLI's errors now tell a missing key from a different one.
3. **CI runs the E2E specs that act as an operator**, skipped until now for want of a `CLI_API_KEY`. `e2e/account-ended.spec.ts` no longer hangs when the page moves on before its click.

### Required actions

- **Take** the starter-owned files (`bin/`, `src/cli/`, `docs/`, `.github/workflows/ci.yml`), re-applying local edits. New: `bin/vite-dev.mjs`, `bin/lib/{deploy-key,prepare-env,idle-shutdown,trace-retention}.ts`, `src/cli/utils/env-file.ts`, `src/worker/lib/cli-key.ts`, and the tests `test/cli-key.test.ts` and `test/scripts/{env-file,prepare-env}.test.ts`.
- **Merge** `src/worker/routes/cli.ts` (the key check moved to `src/worker/lib/cli-key.ts`), `src/worker/types/env.ts` (`DEPLOY_KEY`), `vite.config.ts`, `tsconfig.node.json`, `env/*.template`, `e2e/account-ended.spec.ts`, `AGENTS.md` and `README.md`.
- **`package.json`:** the versions above, and the `dev` script, which now runs `bin/vite-dev.mjs`. Then `npm install` and `npm audit`.
- **Check your `.env.*` files** for repeated keys and for unquoted values containing ` #`.
- **Nothing to do for the keys:** a project with a working `CLI_API_KEY` deploys as before. One without it deploys this release in a short maintenance window, once, because the running version does not know `DEPLOY_KEY`.

---

## 3.12.0 — 2026-11-11

A deleted account's open tabs are told so, like a disabled account's, and deleting a user can no longer stop halfway. The demo's "changes are not saved" toast loses its technical line.

### Breaking changes

- **`deleteUser()` (`src/worker/lib/users.ts`) is one atomic batch** where it was a series of statements, and **`recordUserDeleted()` in `src/worker/lib/login-log.ts` is replaced by `userDeletedQuery()`**, which returns a compiled query for the batch instead of writing. The call signature of `deleteUser(db, user, { actorId, origin })` is unchanged, so the admin, CLI and profile routes need no edit. A project that called `recordUserDeleted` itself switches to `userDeletedQuery` inside its own `runAtomically` batch, or drops the call and uses `deleteUser`.
- **The sign-in log row for a delete is now part of that batch**: if the delete fails, no `user-deleted` row is left behind (before, it was written best-effort, on its own).
- **A deleted account's requests answer 403 `account_deleted`**, where they answered 401 `unauthenticated`. A project with client code that treats every 403 on a stale tab as "not allowed" gets the right behaviour from the browser guard; code of its own may need to handle the new code.
- **`withAccountDisabledGuard(fetch, onEnded, origin)`: `onEnded` now receives the type** (`0` disabled, `1` removed), and `expelToAccountDisabledPage(type = 0)` goes to `/account-disabled?type=N` (`ACCOUNT_DISABLED_PATH` is still `/account-disabled`). A project with its own caller of either function passes or reads the type.

No other contract changes. The database gains one table (migration 0009, additive).

This release also carries the tooling and polish added since 3.11.0, none of it a contract change: `npm run dev:tailnet` (the dev server over HTTPS on a phone through Tailscale, with a QR code), `npm run icons` (every app icon from `branding/icon.png`), a shared pre-commit hook (`.githooks`, activated by `core.hooksPath` through the `prepare` script) that joins hard-wrapped prose in committed Markdown, docs with one line per paragraph, no autofocus on the auth forms, a reworked sessions list and profile actions on mobile, `admin:remove` marker matching that ignores prose, and a maintenance redirect that writes only the starter's own rule, one per environment. Take the changed starter-owned files (`bin/`, `docs/`, `.githooks/`) as usual.

### What it adds

1. **Deleted accounts, 403 `account_deleted`.** `src/shared/account-status.ts` gains `ACCOUNT_DELETED_CODE`, `ACCOUNT_DELETED_MESSAGE`, `accountDeletedBody()`, `isAccountDeletedBody()`, `parseAccountEndedType()` and `accountEndedPath()`. Migration `0009_deleted_account_sessions` adds `deleted_account_sessions` (`token`, `expires_at`, `created_at`; no foreign key, the user is gone): `deleteUser()` copies the user's unexpired session tokens, and any unexpired disable markers of a disabled user, into it before removing anything. `src/worker/lib/session-revocations.ts` replaces `isDisabledAccountSession()` with `endedAccountKind()` (one read answering both kinds; "disabled" ranks first), and adds `deleteMarkerQueries()` and `pruneExpiredDeleteMarkers()`. `src/worker/lib/account-disabled-gate.ts` replaces `carriesDisabledToken()` with `endedAccountOf()` and answers both kinds on the same paths (still read only when a request has no session). The cron (`expired-auth-rows.ts`) and the next delete prune expired markers.
2. **The account page says which.** `/account-disabled?type=1` shows "Account removed" (`accountRemoved.title`, `.body`, `.back` in `i18n.ts`); `?type=0` or no parameter is unchanged (`src/react-app/pages/auth/AccountDisabled.tsx`, `src/react-app/lib/auth/account-disabled.ts`).
3. **`runAtomically(db, queries)`** in `src/worker/db/index.ts`: runs compiled Kysely queries as one unit, as a `D1Database.batch` on D1 (which has no interactive transactions) and as a transaction on PostgreSQL and MySQL. `createDb()` now remembers the D1 binding of each Kysely it makes (a `WeakMap`), which is how `runAtomically` finds it; it throws for a Kysely not made by `createDb()`. Statements in a batch cannot read each other's results.
4. **The demo toast is plain** (D35). `DEMO_READ_ONLY_CODE` joins `src/shared/http-contract.ts` (and `src/worker/middleware/demo.ts` uses it); `describeError()` in `src/react-app/lib/http/interceptor.ts` returns the message alone for that code, with no "HTTP 403 · demo_read_only" line, which other errors still get outside production. The console line keeps the detail.
5. **Tests and E2E:** `test/account-deleted.test.ts` (every delete path, atomic rollback, one gate read, pruning, portable SQL), a cross-db case in `test/support/cross-db-suite.ts` (markers and rollback on PostgreSQL; MySQL when `TEST_MYSQL_URL` is set), the guard and `describeError` cases in `test/account-disabled-guard.test.ts` and `test/http-layer.test.ts`; Playwright specs `e2e/account-ended.spec.ts` and `e2e/demo-toast.spec.ts` with `e2e/support/accounts.ts`, saving screenshots under `e2e/evidence/<spec>/` (gitignored).
6. **Docs:** `docs/MECHANISMS.md` ("Deleted accounts"), `docs/ADMIN.md`, `docs/DATABASES.md` (transactions row), the README.

### Required actions

- **Take** the new files:
  - `src/worker/db/migrations/incremental/0009_deleted_account_sessions.ts`
  - `test/account-deleted.test.ts`
  - `e2e/account-ended.spec.ts`, `e2e/demo-toast.spec.ts` and `e2e/support/accounts.ts`
- **Take** the changed starter-owned files, re-applying local edits: `src/worker/db/index.ts`, `src/worker/middleware/demo.ts`, `test/support/cross-db-suite.ts` and `test/migrations.test.ts` (its D1 database now comes from `createDb()`, so `runAtomically` can find the binding).
- **Merge** the shared and project-owned files:
  - `src/worker/db/migrations/baseline.ts` and `src/worker/db/migrations/index.ts` (the table and the 0009 registration);
  - `src/worker/types/database.ts` (`deleted_account_sessions`);
  - `src/worker/lib/users.ts`, `src/worker/lib/login-log.ts`, `src/worker/lib/session-revocations.ts`, `src/worker/lib/account-disabled-gate.ts` and `src/worker/lib/expired-auth-rows.ts`;
  - `src/shared/account-status.ts` and `src/shared/http-contract.ts`;
  - `src/react-app/lib/auth/account-disabled.ts`, `src/react-app/lib/http/interceptor.ts`, `src/react-app/lib/i18n.ts` and `src/react-app/pages/auth/AccountDisabled.tsx`;
  - `test/account-disabled-guard.test.ts` and `test/http-layer.test.ts`;
  - `.gitignore` (add `e2e/evidence/`), the docs above and `README.md`.
- **Run the migration:** `npm run db:migrate` locally; then `db:migrate:preview:safe` and `db:migrate:production:safe` after deploying (additive: a new table, so the previous code keeps working). If the project already has a migration numbered 0009, number this one next and keep its `legacyName` consistent in `baseline.ts`.
- A project with **its own delete paths** (an admin screen, a script) that must leave open tabs a clear answer calls `deleteUser()` rather than deleting the rows itself; every real deletion in the starter (admin area, `auth delete-user --user`, the profile page) goes through it. The one exception is `DELETE /api/cli/users` (`auth delete-user --all`), a development clean slate: it writes no markers and no `user-deleted` log rows, and it is refused in production (403 on the server, as well as in the CLI). It runs `wipeAuthData()` in `src/worker/lib/users.ts`: one atomic batch of plain DELETEs that empties `sessions`, `session_revocations`, `deleted_account_sessions`, `verifications`, `accounts`, `users`, `login_events` and `user_stats`, and answers `{ success, message, deletedCount }`, the number of users there were just before the batch. A project that adds a table holding per-user auth state adds it to that list.
- A project that **translated** the starter adds these i18n keys to its catalogues: `accountRemoved.title`, `accountRemoved.body` and `accountRemoved.back`.
- **Do not** add a Durable Object for this: the markers are a table, read only on the failed path.
- `package.json`: only `starter.version` changes; procedure step 9 sets it.

---

## 3.11.0 — 2026-11-08

> **3.9.0 and 3.10.0 were published inside the v3.8.0 tag.** The release tagged v3.8.0 was cut after the 3.9.0 and 3.10.0 entries had been written, so it contains them too. A project on 3.8.0 (the `v3.8.0` tag) already has them: upgrading from there, apply only this entry. A project on 3.7.0 or earlier applies 3.8.0, 3.9.0, 3.10.0 and this one, as usual. From this release on, the release command refuses a version that is not the newest entry here.

A page no longer dies under the user when its session ends, and a tab left open under one account can no longer act as another. Disabled accounts get a clear 403 instead of a bare 401.

### Breaking changes

- **Sessions expire after 12 hours without use, not 24.** The value is now `config.auth.session.idleTimeoutSeconds` in `src/config.ts`; set it to `60 * 60 * 24` to keep the old lifetime.
- **`/api/` requests from the app carry `X-Session-Id`, and a mismatch with the session cookie answers 409 `session_changed`** before any handler runs. A client that sends no header is not checked (CLI, curl, a project's own scripts). A project with its own `fetch` wrapper that retries or caches 4xx should let 409 through.
- A disabled account's requests answer **403 `account_disabled`**, where they answered 401 before. A disabled account's sign-in with a **wrong** password used to get 403 and now gets 401 `INVALID_EMAIL_OR_PASSWORD`, the same as any wrong password; only a correct password gets 403. A project that treats every 401 as "sign in again" and 403 as "not allowed" gets the right behaviour from the new client guards; a project with its own client code may need to handle the new code.

No other contract changes. The database gains one table.

### What it adds

1. **Idle expiry and route kinds.** `config.auth.session` (`idleTimeoutSeconds`, `refreshAfterSeconds`) replaces the hard-coded lifetime in `src/worker/middleware/auth.ts`. `src/worker/lib/route-kind.ts` adds the `background` marker: `app.get(path, background, authMiddleware, handler)` reads the session without extending it. `Set-Cookie` is sent only after every gate. The starter marks no route (its background traffic is public).
2. **Disabled accounts, 403.** `src/shared/account-status.ts`, `src/worker/lib/account-disabled-gate.ts`, `src/worker/lib/session-revocations.ts` and migration `0008_session_revocations` (table `session_revocations`: markers of the sessions a disable ended, written on disable, cleared on enable and delete, pruned by the cron in `src/worker/lib/expired-auth-rows.ts`). A `disabled` user field is exposed to the session. The browser guard `src/react-app/lib/auth/account-disabled.ts` and the public page `/account-disabled` (`src/react-app/pages/auth/AccountDisabled.tsx`) take a disabled account out of whatever page it was on.
3. **Every sign-in path checks the proof before refusing a disabled account** (`src/worker/lib/sign-in-guard.ts`, wired in `src/worker/index.ts`; the session hook in `src/worker/middleware/auth.ts` flags its refusal on the request): a wrong password gets the ordinary answer, only a correct one gets 403 `account_disabled`, so the sign-in form never reveals a disabled account. A refused Google callback redirects to `/account-disabled` (the re-login popup reports it to its opener, which leaves for that page), and a refused email verification with auto sign-in answers the same 403.
4. **A session that ends under an open page shows a re-login dialog** instead of throwing the user to the sign-in page (`src/react-app/lib/auth/session-ended.ts`, `held-requests.ts`, `src/react-app/components/auth/SessionEndedDialog.tsx`, `leave-session.ts`). Failed requests are held and replayed after the sign-in (reads merged, writes in order, at most two rounds); a `beforeunload` guard protects held writes; "Use another account" signs out (4 s timeout) and leaves.
5. **The HTTP layer takes `guards`** (`installHttpLayer({ guards })` in `src/react-app/lib/http/interceptor.ts`; `sendReplay` is now exported by `maintenance.ts`), and **Better Auth's client goes through the layer** (`customFetchImpl` in `src/react-app/lib/auth/client.ts`; before, Better Auth's requests bypassed it).
6. **The re-login dialog follows the account's sign-in method** (`src/react-app/lib/auth/reauth-methods.ts`, `social-reauth.ts`, `src/react-app/components/auth/ReauthSocialButton.tsx`, `src/react-app/pages/auth/ReauthComplete.tsx` at `/auth/reauth-complete`): a password field, a Google popup (a redirect if the popup is blocked), or a method the app registers with `registerReauthMethod`. A Google-only account is never asked for a password. A magic-link method is not included; `docs/MECHANISMS.md` ("Adding magic-link sign-in later") lists what to add.
7. **Per-tab session binding:** `src/shared/session-binding.ts`, `src/worker/lib/auth-requests.ts` and the 409 in `src/worker/middleware/auth.ts`. A tab whose account changed carries on silently if it is the same account, and reloads `/` with a toast (`src/react-app/components/auth/SessionReplacedToast.tsx`) if it is another.
8. **Docs:** `docs/MECHANISMS.md` has a "Sessions" section and a "Guards" paragraph in "The HTTP layer"; `docs/ADMIN.md` says what a disabled user's open tab sees; `AGENTS.md` gains the "Background routes" pattern and two Don'ts.

### Required actions

- **Take** the new files:
  - `src/shared/account-status.ts`
  - `src/shared/session-binding.ts`
  - `src/worker/lib/account-disabled-gate.ts`
  - `src/worker/lib/auth-requests.ts`
  - `src/worker/lib/route-kind.ts`
  - `src/worker/lib/session-revocations.ts`
  - `src/worker/lib/sign-in-guard.ts`
  - `src/worker/db/migrations/incremental/0008_session_revocations.ts`
  - `src/react-app/lib/auth/account-disabled.ts`
  - `src/react-app/lib/auth/held-requests.ts`
  - `src/react-app/lib/auth/reauth-methods.ts`
  - `src/react-app/lib/auth/session-ended.ts`
  - `src/react-app/lib/auth/social-reauth.ts`
  - `src/react-app/components/auth/ReauthErrorToast.tsx`
  - `src/react-app/components/auth/ReauthSocialButton.tsx`
  - `src/react-app/components/auth/SessionEndedDialog.tsx`
  - `src/react-app/components/auth/SessionReplacedToast.tsx`
  - `src/react-app/components/auth/leave-session.ts`
  - `src/react-app/pages/auth/AccountDisabled.tsx`
  - `src/react-app/pages/auth/ReauthComplete.tsx`
  - the new tests under `test/` (`account-disabled-guard`, `account-disabled`, `auth-fetch`, `held-requests`, `leave-session`, `reauth-methods`, `route-kind`, `session-binding-client`, `session-binding`, `session-ended`, `session-refresh`, `sign-in-guard`, `social-reauth-server`), and the changes to `test/http-layer.test.ts`.
- **Take** the changed starter-owned files, re-applying local edits: `src/worker/middleware/auth.ts`, `src/worker/db/index.ts`, `vitest.config.ts` and `playwright.config.ts`.
- **Merge** the shared and project-owned files:
  - `src/worker/index.ts` (the sign-in guard, the stale-tab refusal, the disabled-aware get-session and catch-all);
  - `src/react-app/App.tsx` (the `/account-disabled` and `/auth/reauth-complete` routes, both in the list of pages without the top bar);
  - `src/react-app/main.tsx` (`trackPageLeaving`, the `guards` option, `SessionReplacedToast`, `ReauthErrorToast`);
  - `src/config.ts` (`auth.session`);
  - `src/worker/types/context.ts` (the route-kind flag and `sessionRefusedForDisabled`);
  - `src/worker/types/database.ts` (`session_revocations`);
  - `src/worker/db/migrations/baseline.ts` and `src/worker/db/migrations/index.ts` (the table and the 0008 registration);
  - `AGENTS.md`;
  - `src/react-app/lib/http/interceptor.ts`, `src/react-app/lib/http/maintenance.ts` and `src/react-app/lib/http/browser.ts`;
  - `src/react-app/lib/i18n.ts`;
  - `src/react-app/lib/auth/client.ts`;
  - `src/react-app/components/auth/LoginForm.tsx`, `src/react-app/components/auth/ProtectedRoute.tsx` and `src/react-app/components/auth/GoogleSignInButton.tsx` (it now exports `GoogleLogo`);
  - `src/worker/lib/expired-auth-rows.ts` (prunes markers), `src/worker/lib/login-log.ts` (the sign-in log helpers) and `src/worker/lib/users.ts` (clears markers on delete);
  - `src/worker/routes/admin/users.ts` and `src/worker/routes/cli.ts` (write and clear markers on disable and enable).
- **Run the migration:** `npm run db:migrate` locally; then `db:migrate:preview:safe` and `db:migrate:production:safe` after deploying (additive: a new table, so the previous code keeps working). If the project already has a migration numbered 0008, number this one next and keep its `legacyName` consistent in `baseline.ts`.
- A project that **translated** the starter adds these i18n keys to its message catalogues: `session.endedTitle`, `session.endedBody`, `session.useAnotherAccount`, `session.discardHeld`, `session.continueWith`, `session.noMethod`, `session.socialFailed`, `session.reauthFailed`, `session.reauthDone`, `session.replaced`, `accountDisabled.title`, `accountDisabled.body` and `accountDisabled.back`.
- A project with its **own polling or heartbeat routes** marks them `background` (`app.get(path, background, authMiddleware, handler)`), or they keep sessions alive for ever.
- A project with its **own Better Auth client** adds `fetchOptions: { customFetchImpl: createAuthFetch(getSessionEnded()) }` (`src/react-app/lib/auth/client.ts`), or none of the new guards sees its requests.
- A project that adds **magic-link sign-in** later follows the checklist in `docs/MECHANISMS.md`, "Adding magic-link sign-in later" (plugin, `registerReauthMethod` with `offer` because the plugin writes no `accounts` row, error codes, tests).
- `package.json`: only `starter.version` changes; procedure step 9 sets it.

---

## 3.10.0 — 2026-11-01

The product website no longer needs a domain, and it comes with a working contact form. Nothing changes for a project without a website.

### Breaking changes

None. A project that already has a website keeps its `website/` folder and its `website/wrangler.toml` untouched (both are project-owned); the new pieces are there to take if wanted.

### What it adds

1. **A website with no domain** (`npm run setup:website -- --workers-dev`, the default when `config.baseUrls.production` is still `example.com` or already on workers.dev, and what answering `none` to the domain question does): each Worker keeps its free `<worker>.<account>.workers.dev` address, no routes are written and nothing of the app's moves. `--workers-subdomain` names the account's subdomain; otherwise it is read from `APP_BASE_URL` in `.env.<env>` or asked of Cloudflare (a read), and failing that the website's Worker works the app's address out from its own at runtime (`templates/website/src/app-url.ts`). `npm run init` passes `--workers-dev` when it was given no domain. `bin/lib/website.ts` gained `WebsiteMode`, `isNoDomain()`, `workersDevHosts()`, `workersSubdomainOf()`.
2. **A contact form on the website** (`templates/website/src/contact.ts`, `public/js/contact.js`, a section in `index.html`): `POST /api/contact` on the website's own Worker, sent to your inbox through Cloudflare Email Service with a `[[send_email]]` binding of the website's own (`CONTACT_EMAIL`; free to the account's verified destination addresses), the visitor as Reply-To; a hidden-field trap, a minimum fill time, a same-origin check and a per-IP rate limit (`CONTACT_RATE_LIMITER`). `DEMO_MODE` makes it check and send nothing; locally it writes messages to the terminal; deployed without `CONTACT_TO` it answers "not set up yet". Works without JavaScript (redirect to `#contact-<outcome>`, shown with `:target`). `setup:website` writes the bindings and `CONTACT_TO` / `CONTACT_FROM` into the website's `wrangler.toml` and asks where messages go (`--contact-to`).
3. **The app and the website follow the system theme** until someone picks one (both used to start light): in the app, `defaultTheme` in `src/react-app/main.tsx` and `components/theme-provider.tsx` and the inline script in the root `index.html`; in the website, the inline script in `index.html` and `maintenance.html`, `resolveTheme()` in `public/js/app-link.js` and `public/js/site.js`. A choice already stored in the browser is kept. To keep starting light, pass `defaultTheme="light"` and use `'light'` in the inline script.
4. **Docs:** `docs/WEBSITE.md`, *The contact form* and *No domain yet*; the README ranks the ways to start a project (agent, "Use this template", fork, clone).
5. **Sessions per device, and ending just one.** Where only "sign out everywhere" existed, a user now sees each device they are signed in on (browser and device from the user agent, IP, country, signed in, last seen, active or idle, "This device" on the current one) and can end one session or all the others; an admin can do it for any user, and the CLI too. **Profile:** a "Where you're signed in" panel (`components/DevicesPanel.tsx`) on `Profile.tsx`, over `GET /api/profile/sessions`, `DELETE /api/profile/sessions/:id` (the current session is refused: that is sign-out) and `POST /api/profile/sessions/sign-out-others` (`src/worker/routes/sessions.ts`, mounted in `src/worker/index.ts`). **Admin user page:** a Sessions tab, an `AdminTable` in `fullData` mode (`pages/users/UserSessions.tsx`) with the row action "Sign out this device", over `GET /api/admin/users/:id/sessions` and `POST /api/admin/users/:id/sessions/:sessionId/sign-out`, recorded as `session-revoked` with the admin as actor; a session that is not that user's is a 404. **CLI:** `show-user` lists each live session with a short id, and `sign-out-user --session <id>` ends one (a unique prefix of 4 or more characters is enough; without it, every session as before), over `GET /api/cli/users/:email/sessions` and `POST /api/cli/users/:email/sessions/:sessionId/sign-out`. Tokens are never sent; the country of a session is the one of the sign-in that opened it (`login_events.session_id`); in a demo the IPs are masked and the writes refused, with no new `ALLOWED_WRITES` entry (the accounts are shared). The list is built in `src/worker/lib/user-sessions.ts` and typed in `src/shared/sessions.ts`; `sessionStatus()` joined `src/shared/user-status.ts`; `revokeSessions()` in `src/worker/lib/users.ts` now returns how many it ended and takes an `except` session, and `revokeSession()` is new; `countryName()` moved to `src/react-app/lib/country.ts` (`admin-util.ts` re-exports it), so the profile page does not depend on the admin area. `vitest.config.ts` now pins `DEMO_MODE: ""` for the tests, so a developer's `.env.local` demo switch no longer turns every write test into a refusal.
6. **Rows slide to their new place** in every `AdminTable` when a sort, a search or a deletion moves them, rather than jumping (`src/react-app/admin/row-motion.ts`, used by `AdminTable.tsx`; each row carries `data-row-key`). It uses the Web Animations API, does nothing under *reduce motion*, and needs no change to a list.

### Required actions

- **Take** `templates/website/` (new `src/contact.ts` and `public/js/contact.js`; changed `src/worker.ts`, `src/app-url.ts`, `index.html`, `maintenance.html`, `styles.css`, `public/js/app-link.js`, `public/js/site.js`), `test/scripts/website-contact.test.ts`, and **merge** `bin/lib/website.ts`, `bin/setup-website.ts`, `bin/init.ts`, `test/scripts/website.test.ts`, `e2e/website.spec.ts` and `docs/WEBSITE.md`.
- A project **with** a website that wants the form: copy `src/contact.ts`, `public/js/contact.js` and the route in `src/worker.ts` into its website folder, add the contact section to its page, and add to each environment of `website/wrangler.toml` the `CONTACT_TO` / `CONTACT_FROM` vars, the `[[env.<env>.send_email]]` binding named `CONTACT_EMAIL` and the `[[env.<env>.ratelimits]]` binding named `CONTACT_RATE_LIMITER` (docs/WEBSITE.md shows the block). Verify a destination address and onboard the sending domain in the Cloudflare dashboard.
- **Sessions per device:** **take** `src/shared/sessions.ts`, `src/worker/lib/user-sessions.ts`, `src/worker/routes/sessions.ts`, `src/react-app/components/DevicesPanel.tsx`, `src/react-app/lib/country.ts`, `src/react-app/admin/pages/users/UserSessions.tsx` and `test/sessions.test.ts`; **merge** `src/shared/user-status.ts`, `src/worker/index.ts` (mount `/api/profile/sessions` before `/api`), `src/worker/lib/users.ts`, `src/worker/routes/cli.ts`, `src/worker/routes/admin/users.ts`, `src/react-app/admin/pages/users/UserForm.tsx`, `src/react-app/lib/admin-util.ts` (the `countryName` re-export), `src/react-app/pages/Profile.tsx`, `src/cli/utils/db.ts`, `src/cli/utils/output.ts`, `src/cli/commands/manage-auth/sign-out-user.ts`, `vitest.config.ts`, `test/admin.test.ts`, `AGENTS.md`, `README.md`, `docs/ADMIN.md` and `docs/MECHANISMS.md`. A project that removed the admin area skips the admin files (`UserSessions.tsx`, `UserForm.tsx`, the `routes/admin/users.ts` endpoints, `test/admin.test.ts`) and keeps the rest.
- **System theme:** **merge** `src/react-app/main.tsx`, `src/react-app/components/theme-provider.tsx` and the inline script in the root `index.html` (each defaults to `"system"`).
- **Row motion:** **take** `src/react-app/admin/row-motion.ts` and **merge** `src/react-app/admin/components/AdminTable.tsx`; a project that removed the admin area skips both.
- Otherwise no action.

---

## 3.9.0 — 2026-11-01

Google sign-in is off in a new project and set up by one command; the sign-in button now follows what the server can actually do.

### Breaking changes

1. **`config.auth.enableGoogleAuth` ships as `false`.** A project that had it on keeps it on — the value is yours (`src/config.ts` is project-owned). A *new* project no longer shows a Google button it cannot honour.
2. **The button is decided by the server, not by the flag.** `GET /api/` gained `googleAuth` (the flag **and** both credentials in that Worker), read through the new `src/react-app/lib/auth-features.ts` (`useAuthFeatures()`). `LoginForm` and `SignUp` use it instead of `config.auth.enableGoogleAuth`. Anywhere your own UI gates on that flag should do the same, or it will keep offering a button that locks up where the secrets are not synced.

### What it adds

3. **`npm run setup:google`** (`bin/setup-google.ts`, decisions and probes in `bin/lib/google-oauth.ts`): prints every value the Google console needs — origins and `/api/auth/callback/google` per environment — then **verifies** without a browser (Google's authorization endpoint says whether the client exists and whether each redirect URI is registered; the token endpoint says whether the secret is right), writes the credentials into each `.env.<env>`, turns the flag on and offers to sync. `--check` only verifies and exits non-zero when something is wrong; `--client-id` / `--client-secret` / `--yes` / `--sync` / `--dry-run` for automation.
4. **A project cloned from the starter is cut loose from it.** `npm run init` removes the starter's `origin` remote and its inherited release tags (`--keep-git` keeps them, with a warning), and `npm run deploy:production` refuses to release while either is there: otherwise the release is pushed to the starter's repository and numbered from the starter's latest tag. New in `bin/lib/project-git.ts`; `bin/init.ts` also refuses to run against a project the caller is not standing in.
5. **`docs/GOOGLE_AUTH.md`**, and `npm run setup:website` now asks Cloudflare (read-only, skipped without credentials) who already serves the hostnames it is about to use. The token and account helpers moved to `bin/lib/cloudflare-api.ts`.

### Required actions

- **Take** `bin/setup-google.ts`, `bin/lib/google-oauth.ts`, `bin/lib/project-git.ts`, `src/react-app/lib/auth-features.ts`, `docs/GOOGLE_AUTH.md` and the new tests (`test/scripts/{google-oauth,project-git}.test.ts`). **Merge** `src/worker/index.ts` (the `googleAuth` field), `LoginForm.tsx`, `SignUp.tsx`, `package.json` (`setup:google`), `bin/setup-domain.ts`, `bin/setup-website.ts`, `bin/init.ts`, `bin/deploy-production.ts`, `bin/lib/cloudflare-api.ts`, `env/*.template`, `AGENTS.md`, `README.md` and `docs/AGENTS_SETUP.md`.
- A project **using** Google sign-in: nothing changes, but run `npm run setup:google -- --check` once — it is also the check to run after any change to an app URL.
- A project **not** using it: no action. If you want the starter's default, set `enableGoogleAuth: false`.

---

## 3.8.0 — 2026-10-31

An **optional** product website: a marketing site on the apex domain, served by a Worker of its own, with the app moved to `app.<domain>`. Nothing changes for a project that does not turn it on.

### Breaking changes

None. Every existing command behaves exactly as before until `npm run setup:website` is run, and the feature's switch (`website.config.ts`) does not exist until then.

### What it adds

1. **`npm run setup:website`** (`bin/setup-website.ts`, decisions in `bin/lib/website.ts`): scaffolds the site from `templates/website/`, writes its `wrangler.toml`, moves the app's routes to `app.*` (taking the website's own hostnames out of them, or the next app deploy would take the apex back), repoints `APP_BASE_URL` / `CLI_API_URL_*` / `config.baseUrls`, adds the scripts and writes `website.config.ts`. Local files only — nothing remote. Idempotent. It asks for each value it was not given, offering a default Enter accepts; `--defaults` (or no terminal) takes the defaults instead. Options: `--domain`, `--subdomain`, `--dir`, `--preview-host`, `--preview-app-host`, `--defaults`, `--yes`, `--dry-run`.
2. **`website.config.ts`** is the switch; `bin/lib/website-config.ts` reads it (`loadWebsiteConfig()` → `null`). Scripts ask it instead of guessing from a folder on disk.
3. **New scripts, added only by the setup:** `dev:website`, `dev:all` (`bin/dev-all.ts`), `check:website`, `deploy:website:preview|production` (`bin/deploy-website.ts`), `deploy:all:preview|production`, and `check` extended to cover both Workers. `dev`, `deploy:preview` and `deploy:production` stay app-only.
4. **`bin/deploy-production.ts`** gains `--website-only` (deploy the site, cut no release) and `--with-website` (the release, then the site).
5. **`npm run setup:domain -- <host> --website`** attaches a hostname to the website's Worker and leaves the app's URL alone (`bin/lib/custom-domain.ts` gained `configPath` and `appUrl` options).
6. **`npm run init`** offers the website at the end (off by default; `--website` non-interactively).
7. **Worktrees:** `bin/worktree-website`, offered by `paseo.json` as the `website` service (added by the setup).
8. **`playwright.config.ts`** starts the website's dev server when there is one, and publishes its address as `WEBSITE_BASE_URL`; `e2e/website.spec.ts` skips itself otherwise.
9. **`tsconfig.website.json`** (referenced from `tsconfig.json`) typechecks the site's Worker — the template, and the project's copy — without the app's `worker-configuration.d.ts`; `eslint.config.js` lints the site's plain-JS modules.
10. **Docs:** `docs/WEBSITE.md` (what, why, options, dev, deploys, the maintenance page, and the manual cutover for a project already live on its apex), plus sections in `README.md`, `AGENTS.md` and `docs/DEPLOYMENT.md`.

### Required actions

- **Take** the added files: `templates/website/`, `bin/setup-website.ts`, `bin/dev-all.ts`, `bin/deploy-website.ts`, `bin/worktree-website`, `bin/lib/website.ts`, `bin/lib/website-config.ts`, `tsconfig.website.json`, `docs/WEBSITE.md`, `e2e/website.spec.ts`, `test/scripts/website*.test.ts`. **Merge** `package.json` (`setup:website`, `test:website:integration`), `tsconfig.json` (the new reference), `eslint.config.js`, `playwright.config.ts`, `bin/init.ts`, `bin/setup-domain.ts`, `bin/deploy-production.ts`, `bin/lib/custom-domain.ts`, `AGENTS.md`, `README.md` and `docs/DEPLOYMENT.md`.
- Nothing else is required: without `website.config.ts` the project behaves exactly as it did. Verify with the standard commands.
- **To adopt the website**, run `npm run setup:website -- --dry-run`, then without it, and read `docs/WEBSITE.md`. If the app is **already live on the apex domain**, the move to `app.<domain>` is a cutover whose order matters (`APP_BASE_URL` applies the moment it is synced, and `wrangler deploy` reassigns a Custom Domain rather than refusing it): follow *Moving a live project* in `docs/WEBSITE.md` and do preview first. Sessions on the old origin are not carried over — cookies are host-only, so users sign in again once.
- If the project uses the emergency maintenance redirect, point `maintenance.redirectTo` at `https://<site>/maintenance` once the site is live.

---

## 3.7.0 — 2026-10-30

An example admin area at `/admin` (roles, user management, sign-in history), one table for every admin list, action buttons for forms and lists, and a sign-in log that keeps a permanent history.

### Breaking changes

1. **Roles.** `src/shared/roles.ts` defines `user` < `admin` < `superadmin` (`hasRole()`); Better Auth carries the role as an additional field (`session.user.role`), and `requireRole("admin")` (`src/worker/middleware/roles.ts`) protects routes after `authMiddleware`. `npm run auth set-role` uses the same list.
2. **The admin area** (`src/react-app/admin/`, `src/worker/routes/admin/`, mounted in `App.tsx` and `src/worker/index.ts` on lines marked `[admin-area-line]`): dashboard, users (list, form, activity) for admins and up. `npm run admin:remove` (`bin/remove-admin.ts`) deletes it and its markers; `docs/ADMIN.md`.
3. **`AdminTable`** (`docs/ADMIN_TABLE.md`): every admin list on one component. Its endpoints speak `?ofs=&c=&q=&s=-field` and answer `{ items, total }` (`parseListQuery` in `src/shared/admin-list.ts`); the browser works out pages, loads one ahead and keeps a configurable cache (`adminConfig.table`).
4. **Action buttons** (`src/react-app/components/actions/`, `docs/ACTION_BAR.md`): `ActionBar` with `ButtonSave`, `ButtonCancel`, `ButtonDelete`, `ButtonNew`, `ButtonPrint`, `ButtonBack`, connected to a form with `useRecordForm()`; actions are announced as global events, shown as toasts by default.
5. **`components/ui` edits, marked `// project:`**: `button.tsx` (the `outline` look and a `success` variant), `form.tsx` (`content-start`), `sidebar.tsx` (the mobile sheet). `index.css` gains the `success`, `warning`, `info`, `button-outline` and `panel-header` tokens and the `action-bar` classes.
6. **Migrations 0006 and 0007:** `login_events` gains `event`, `method`, `session_id`, `actor_id` and `duration_seconds`; new table `user_stats` (per-user totals that survive pruning); `users.disabled`. `baseline.ts` includes them. Both are `expand`.
7. **Sessions and the sign-in log** (`src/worker/middleware/auth.ts`, `src/worker/lib/login-log.ts`): sessions expire after 24 hours without use (`updateAge` 60 s); a disabled user cannot sign in, and enabling it off signs them out everywhere; sign-ins, failures, sign-outs, expired and revoked sessions and account deletions are recorded with method, duration and who caused them; the client IP is read from `cf-connecting-ip`. Deleting a user goes through `deleteUser()` (`src/worker/lib/users.ts`), which records it.
8. **The sign-in log is no longer pruned by default.** It used to keep 90 days; it now keeps everything unless `AUTH_LOG_RETENTION_DAYS` is set. IPs are personal data: set it if your privacy notice promises a limit.
9. **Deploys with migrations use a maintenance window.** A release that brings `expand` migrations used to run them before the deploy, with the old code; only the new code can apply them, so the deploy now applies them in a short maintenance window (`bin/lib/migration-plan.ts`, `bin/deploy-pipeline.ts`).
10. **Demo mode:** `DEMO_EMAIL` may list several accounts, comma-separated (one per role), sharing `DEMO_PASSWORD`; `GET /api/demo` answers `{ accounts: [{ email, password, role }] }` (`useDemoAccounts()` replaces `useDemoAccount()`); IPs are shown masked and `/api/auth/list-sessions` is refused.
11. **Auth CLI:** new `enable-user`, `sign-out-user` and `user-activity`; `list-users` and `show-user` show status, sign-in totals, time in session and live sessions. The `/api/cli/*` user routes answer the richer `CliUserSummary` / `CliUserDetails`.
12. **`bin/worktree-dev` writes the host Vite listens on** into `APP_BASE_URL` and `CLI_API_URL` (`127.0.0.1` by default, rather than `localhost`).

### Required actions

- **Take** the added files: `src/react-app/admin/`, `src/react-app/components/actions/`, `src/react-app/components/Panel.tsx`, `src/react-app/lib/admin-util.ts`, `src/shared/{roles,admin-list,admin-users,browser,user-status}.ts`, `src/worker/routes/admin/`, `src/worker/middleware/roles.ts`, `src/worker/lib/users.ts`, the migrations `0006_login_event_kind.ts` and `0007_user_stats_and_log_detail.ts`, the three new CLI commands, `bin/remove-admin.ts`, `bin/lib/migration-plan.ts`, `docs/{ADMIN,ADMIN_TABLE,ACTION_BAR}.md` and the new tests. **Merge** the rest of the diff, `App.tsx`, `src/worker/index.ts`, `baseline.ts`, `migrations/index.ts`, `src/worker/types/database.ts`, `components/ui/{button,form,sidebar}.tsx`, `index.css`, `package.json` (`admin:remove`) and `AGENTS.md` among them.
- If the project has its own migrations 0006 or 0007, renumber the starter's as *Rules for database migrations* says.
- If the project doesn't want an admin area, take it and run `npm run admin:remove` (`--dry-run` first): the roles, the sign-in log and the CLI stay.
- Set `AUTH_LOG_RETENTION_DAYS` in each `.env.<env>` if the sign-in log must not be kept for ever.
- In demo mode, list one account per role in `DEMO_EMAIL` if the demo should show the admin area, and give each its role (`npm run auth set-role`).
- Deploy as usual: the deploy applies 0006 and 0007 in a maintenance window. Verify: the standard commands, then sign in as an admin and open `/admin/users`.

---

## 3.6.0 — 2026-10-30

A custom domain in one command, with or without CI; `.env` changes reach CI deploys; worktrees on another port and pnpm installs, found in use.

### Breaking changes

1. **The worker tests no longer read the port from `.env.local`.** Wrangler loads `.env.local` into the test Worker too, so a worktree whose dev server ran on another port failed `worker.test.ts › can sign in` (origin `http://localhost:5173` refused). `vitest.config.ts` now pins `APP_BASE_URL` in the test bindings.
2. **pnpm installs without approving build scripts by hand.** pnpm 11 refuses to install until each install script is approved, and reads approvals only from `pnpm-workspace.yaml` (no longer gitignored). The new file allows `esbuild` and `workerd` and denies `fsevents`, for pnpm 11 (`allowBuilds`) and 10 (`onlyBuiltDependencies`). npm ignores it.
3. **`bin/worktree-setup` installs with the source checkout's package manager:** pnpm when it has a `pnpm-lock.yaml` (copied into the worktree), npm otherwise, and says which to use.
4. **`deploy:production` syncs `.env.production` in the CI modes too.** It used to print a reminder; it now runs `sync-build-vars` and `sync-secrets` just before promoting the branch, so the CI build reads the current values. New `npm run sync-env -- <env>` does both, for a preview deployed by a push.
5. **New `npm run setup:domain -- <hostname> [--env preview]`** (`bin/setup-domain.ts`, `bin/lib/custom-domain.ts`): attaches the hostname to the environment's Worker through the API, waits until it answers (asking the zone's own nameservers, so no resolver caches "no such host" while the record is being created), adds `routes = [{ pattern = "<hostname>", custom_domain = true }]` under `[env.<env>]` in `wrangler.toml`, then sets `APP_BASE_URL` / `CLI_API_URL_<ENV>` and syncs them. Works with the `.env.setup.local` token or wrangler's login. Once a Worker has routes, wrangler's default turns its `workers.dev` URL off at the next deploy (`workers_dev = true` keeps it).
6. **`deploy:production` makes sure the release builds.** Workers Builds once started no build for a release push (the webhook was lost). After promoting, it now checks that a build started and, after two minutes without one, starts it through the API (new `bin/lib/workers-builds.ts`).
7. **`setup:ci` attaches the environment's domain:** `--domain <hostname>` for production, or an `APP_BASE_URL` already set to a domain (as `npm run init` writes). The first deploy of such an environment runs on `workers.dev`, which it used to skip, failing its migrations. `fillEnv()` (`bin/lib/setup-ci.ts`) takes `{ overwrite: true }`.
8. **`cf()` (`bin/lib/cloudflare-api.ts`) accepts a 200 with an empty body**, which some DELETEs return; it threw.

### Required actions

- **Take** `pnpm-workspace.yaml`, `bin/worktree-setup`, `bin/setup-domain.ts`, `bin/sync-env.ts`, `bin/lib/custom-domain.ts`, `bin/lib/workers-builds.ts` and `test/scripts/custom-domain.test.ts`. **Merge** `bin/deploy-production.ts`, `bin/setup-ci.ts`, `bin/lib/cloudflare-api.ts`, `bin/lib/setup-ci.ts`, `bin/init.ts`, `vitest.config.ts`, `.gitignore` (drop the `pnpm-workspace.yaml` line), the `setup:domain` and `sync-env` scripts in `package.json`, and the worktree section and command lines of `AGENTS.md`.
- If a domain is attached to a Worker by hand (dashboard), nothing is required; `npm run setup:domain -- <hostname> --dry-run` shows what it would add to `wrangler.toml`.
- If your project already has a `pnpm-workspace.yaml` (from `pnpm approve-builds`, or a workspace), merge the build approvals into it. If the starter lives in a subfolder of a pnpm workspace, move them to the workspace root's and delete the subfolder's (`docs/VITE_CLOUDFLARE_BRIDGE.md`).
- Verify: `npm test` with `APP_BASE_URL` in `.env.local` on a port other than 5173; with pnpm, `pnpm install` runs without `ERR_PNPM_IGNORED_BUILDS`; `npm run deploy:production -- --dry-run`.

---

## 3.5.0 — 2026-10-29

Deploying with Cloudflare Workers Builds is set up by one command, `npm run setup:ci`; the first deploy of an environment works without preparation; and git worktrees run on their own, with or without Paseo.

### Breaking changes

1. **Fixed: in dev, sign-in worked only on port 5173.** The Better Auth client (`src/react-app/lib/auth/client.ts`) used `http://localhost:5173` in dev; it now uses the page's origin, which is the API's in dev too.
2. **The E2E tests follow `APP_BASE_URL` in `.env.local`** when it is a localhost URL (`playwright.config.ts`), instead of always port 5173, so they test the checkout they run in.
3. **The first deploy of an environment creates its Worker.** `bin/deploy-pipeline.ts` asked the not-yet-deployed Worker for its migrations and failed. When the Worker does not exist (new `bin/lib/worker.ts`), it now builds, deploys with the secrets uploaded alongside the code (`wrangler deploy --secrets-file`, from the new `sync-secrets --to-file`; secrets put afterwards make a second version, and the migrations could reach the first, which has no `CLI_API_KEY`), then runs every migration.
4. **A Workers Builds build started through the API reports a commit again.** It sets `WORKERS_CI_COMMIT_SHA` to the branch name; `resolveBuildInfo()` now takes it only when it is a hash, and asks git otherwise.
5. **`sync-secrets` no longer sends `CLI_API_URL*` to the Worker** (they are build variables, read by the deploy scripts, not by the Worker), and takes `--force` to sync without the change check.
6. **New `npm run setup:ci`** (`bin/setup-ci.ts`, `bin/lib/setup-ci.ts`): creates the D1 databases, fills `.env.preview` / `.env.production`, deploys each environment the first time, creates or corrects the Workers Builds triggers, syncs build variables and secrets, protects the release branch with a GitHub ruleset and sets `mode: "workers-builds"`. Idempotent; `--dry-run`. The Cloudflare API client moved to `bin/lib/cloudflare-api.ts`.
7. **Git worktrees:** `bin/worktree-setup` (dependencies, `.env.local`, a copy of the local D1 database) and `bin/worktree-dev [port]` (dev server on a port of its own, written into `.env.local`). `paseo.json` runs them under Paseo; elsewhere, including worktrees Claude Code creates, they are run by hand (`AGENTS.md`, *Working in a git worktree*). `.claude/worktrees/` is gitignored.

### Required actions

- **Take** `bin/setup-ci.ts`, `bin/lib/{setup-ci,cloudflare-api,worker}.ts`, `bin/worktree-setup`, `bin/worktree-dev` (keep them executable), `paseo.json` and `test/scripts/setup-ci.test.ts`. **Merge** `bin/deploy-pipeline.ts`, `bin/sync-build-vars.ts`, `bin/sync-secrets.ts`, `bin/lib/build-info.ts`, `test/scripts/release.test.ts`, `playwright.config.ts`, `src/react-app/lib/auth/client.ts`, `.gitignore`, the `setup:ci` script in `package.json`, and the worktree section and command lines of `AGENTS.md`.
- If your project changed `src/react-app/lib/auth/client.ts` to point at another API host, keep that.
- If you set up Workers Builds by hand, `npm run setup:ci -- --dry-run` shows what it would correct; nothing is required.
- Verify: `npm test`, `npm run test:e2e`, `npm run setup:ci -- --dry-run` (changes nothing).

---

## 3.4.1 — 2026-10-29

Workers Builds without a deploy hook: the guarantee that only a tagged release reaches production now lives in the deploy itself.

### Breaking changes

1. **A CI production deploy refuses a commit without its release tag.** `bin/deploy-pipeline.ts`, in CI with `--env production`, checks that `HEAD` carries `vX.Y.Z` for the version it reports (new `bin/lib/release-tag.ts`; the tag is looked up on `origin` when the CI clone has none), and fails otherwise. When it cannot reach `origin` it says so and deploys. 3.3.0 promised that a push to the deployment branch without a tag deploys nothing, but nothing enforced it.
2. **No more deploy hook.** Workers Builds builds every push to its branch and has no switch to stop it, so the documented setup — automatic builds off, a deploy hook called by `deploy:production` — could not be built. `deploy:production` no longer reads `DEPLOY_HOOK_URL`: in `workers-builds` mode, pushing the tag and then promoting the branch is the trigger.
3. **Workers Builds settings in `docs/DEPLOYMENT.md`:** build command `npm run build:production` (Workers Builds installs dependencies itself; `npm ci &&` installed them twice), *Enable Preview Builds* off, and the settings of the preview Worker.

### Required actions

- Take `bin/lib/release-tag.ts` and the change to `test/scripts/release.test.ts`; merge `bin/deploy-pipeline.ts`, `bin/deploy-production.ts` and `bin/sync-secrets.ts` (comment only).
- In `workers-builds` mode: delete `DEPLOY_HOOK_URL` from `.env.production` and the deploy hook in the dashboard (it would build a second time); set the build commands and *Enable Preview Builds* as `docs/DEPLOYMENT.md` shows. In other modes, nothing to do.
- Verify: `npm test`; in a CI mode, `npm run deploy:production -- --dry-run`.

---

## 3.4.0 — 2026-10-29

Lighter dependencies (React lint rules from `eslint-plugin-react-x`, the shadcn/ui components as the CLI writes them), and release tooling the starter now uses on itself: a CI gate in `deploy:production`, the `APP_VERSION_FROM` release field, and the preview version suffix.

### Breaking changes

1. **React lint rules come from `eslint-plugin-react-x`**, which replaces `eslint-plugin-react-hooks` (devDependency) in `eslint.config.js`. The official plugin loads Babel to run the React Compiler's analysis; `react-x` has no Babel in its tree. It reports more than the old rules did: in the starter it found `matchMedia` read during render (`Logo.tsx`, now `useSyncExternalStore`) and React 18 context APIs (`theme-provider.tsx` / `theme-context.tsx`, now `<Context value>` and `use()`). New `docs/DEPENDENCIES.md` records why each dependency is here and what was dropped.
2. **The shadcn/ui components are reinstalled from the CLI, and only a lighter set ships.**
    - **Installed as the CLI writes them** (style `new-york`), importing from `radix-ui` (one package, replacing the 27 `@radix-ui/react-*` packages) and `cn` (replacing `clsx` + `tailwind-merge`). `@/lib/utils` now re-exports `cn` from the `cn` package.
    - **No longer shipped**, with their packages: `chart` (`recharts`), `carousel` (`embla-carousel-react`), `drawer` (`vaul`), `calendar` (`react-day-picker`), `input-otp` (`input-otp`), `resizable` (`react-resizable-panels`), `sonner` (`next-themes`; toasts still come from the `sonner` package). Also gone: the starter's split-out helper files `badge-variants.ts`, `button-variants.ts`, `toggle-variants.ts`, `form-hooks.ts`, `sidebar-hooks.ts` and `navigation-menu-style.ts`; their exports are back in the component files, as shadcn writes them (`buttonVariants` from `ui/button`, `useFormField` from `ui/form`, `useSidebar` from `ui/sidebar`, and so on).
    - **New:** `button-group`, `empty`, `field`, `input-group`, `item`, `kbd`, `native-select`, `spinner`.
    - **`TooltipProvider`** is now mounted once in `main.tsx`, so a `Tooltip` works anywhere without a provider of its own.
    - `src/react-app/hooks/use-mobile.tsx` is renamed `use-mobile.ts`, the name the CLI uses.
    - `eslint.config.js` turns off, for `components/ui/` only, the rules that flag code as the CLI writes it.
    - `docs/SHADCN_COMPONENTS.md` is now the whole catalogue, with what is installed, the install command for the rest, and how to change a component.
    - **`components/ui/` is now project-owned** (see *File ownership*).
3. **Fixed: the sign-up and reset-password forms switched from uncontrolled to controlled inputs** (a React warning in the console). They now give `react-hook-form` `defaultValues`.
4. **`deploy:production` will not release a commit whose CI failed.** Before changing anything it reads the GitHub Actions checks of `main` through the `gh` CLI, stops on a failed one and waits for running ones. In the `workers-builds` / `external-ci` modes it then pushes the release commit and waits for its checks too, before tagging and promoting, so a deployment branch protected by required checks accepts it; a failure there leaves no tag, and the next run releases the same version. Without GitHub Actions, on another host, or without `gh` it prints a note and goes on as before. New `--no-ci-check` skips it. New `bin/lib/ci-checks.ts`.
5. **`APP_VERSION_FROM=starter` also selects the field `deploy:production` bumps and tags** (`starter.version` instead of `version`), and the one it compares with the latest tag. Projects do not set it, and nothing changes for them; it is how the starter releases itself without moving the `0.0.1` new projects start from. The version arithmetic moved to `bin/lib/release-version.ts`.
6. **Preview builds report `X.Y.Z+preview.<commit>`**, as `docs/DEPLOYMENT.md` already said they did. `resolveBuildInfo()` (`bin/lib/build-info.ts`) takes the environment as a second argument; `vite.config.ts`, `bin/db.ts` and `bin/deploy-pipeline.ts` pass it.
7. **`.github/workflows/demo.yml` is removed.** The starter's demo is now deployed by its own `deploy:production`, and the workflow never did anything in a project.
8. **New `scripts` Vitest project** (`vitest.config.ts`): Node tests for the release tooling, in `test/scripts/`. The `worker` project excludes that directory.

### Required actions

- **Lint (1):** in `package.json`, replace `eslint-plugin-react-hooks` with `eslint-plugin-react-x`; merge `eslint.config.js`. Fix what `npm run lint` now reports, or turn individual rules off with a reason. Take `docs/DEPENDENCIES.md`, keeping its *Project choices* section for your own entries.
- **shadcn/ui (2): keep the components your project uses.** Do not delete files from `components/ui/` because the starter dropped them, and keep the packages they need (`npm ls` shows which). Then, either:
  - **move to the new set:** `npx shadcn@latest add <the components you have> --overwrite`, then re-apply your own edits to them (mark them `// project:`). Replace imports of the removed helper files (`@/components/ui/button-variants` → `@/components/ui/button`, `form-hooks` → `form`, `sidebar-hooks` → `sidebar`, `badge-variants` → `badge`, `toggle-variants` → `toggle`, `navigation-menu-style` → `navigation-menu`). Add `cn` and `radix-ui` to `package.json`, and remove the `@radix-ui/react-*`, `clsx` and `tailwind-merge` packages nothing imports any more. Take the `components/ui/` override in `eslint.config.js`;
  - **or keep your current components** as they are. Leave out the new `components/ui/` lint override if they lint clean without it.
  - In both cases, merge `main.tsx` (`TooltipProvider`). If your app already mounts one higher up, keep just one.
  - If the CLI appends variables to `index.css` that you already define (`--sidebar-*`), keep one copy.
- **Forms (3):** merge `SignUp.tsx` and `ResetPassword.tsx` if you have not changed them; otherwise give your own `useForm` calls `defaultValues`.
- **Release tooling (4–6, 8):** take `bin/lib/build-info.ts`, `bin/lib/ci-checks.ts`, `bin/lib/release-version.ts` and `test/scripts/`; merge `bin/deploy-production.ts`, `bin/db.ts`, `bin/deploy-pipeline.ts`, `vite.config.ts` (`resolveBuildInfo(…, mode)`) and `vitest.config.ts`. Do not set `APP_VERSION_FROM`.
- If you release from a machine without `gh`, or your CI is not GitHub Actions, nothing to do: the gate reports that it cannot check. If a release must go out with CI red, use `--no-ci-check`.
- Optional, in a CI mode: protect the deployment branch with your CI's checks required, as `docs/DEPLOYMENT.md` (*`workers-builds`*) describes.
- **Demo workflow (7):** delete `.github/workflows/demo.yml` unless you use it.
- Verify: `npm run type-check`, `npm run lint`, `npm test`, `npm run deploy:production -- --dry-run` (shows the release field and the CI state, changes nothing).

---

## 3.3.0 — 2026-10-24

Node 24 LTS, a generic `wrangler.toml` environment merge, a safer deploy pipeline with maintenance mode, a global HTTP layer (errors, lost connections, new versions, client error reports), and removal of decorative scaffolding.

### Breaking changes

1. **Node.js 24.22.1 or later** (`.nvmrc` `24.22.1`, `engines.node: ">=24.22.1"`, `@types/node` `^24`). 24.22.1 is the current LTS and the first release on that line with the October 2026 security fixes (patched lines: 22.23.4 / 24.22.1 / 26.12.1). The previous requirement was Node 26, which is not an LTS line.
2. **`vite.config.ts` merges `[env.*]` generically.** The hand-written per-key parsers are gone, replaced by a real TOML parse (`smol-toml`, new devDependency) that copies **every** key under `[env.preview]` / `[env.production]` onto the generated flat config. Adding a binding to `wrangler.toml` no longer requires mirroring it in `vite.config.ts`. A build-time `[wrangler-env]` warning fires when a non-inheritable key is set only at the top level.
3. **The `ExampleCounter` Durable Object is removed**, with its route (`/api/counter`), binding `EXAMPLE_COUNTER`, the `[[durable_objects.bindings]]` and `[[migrations]]` blocks in `wrangler.toml`, and its test. The starter now ships no Durable Object.
4. **The `KV_RATE` scaffolding is removed.** It was parsed by `vite.config.ts` but never declared in `wrangler.toml` nor used anywhere in `src/`.
5. **New `deploy.config.ts`** at the repository root (committed), holding the deploy mode, deployment branches, maintenance mechanism and failure-report address. `tsconfig.cli.json` includes it.
6. **New `npm run maintenance`** (`bin/maintenance.ts`): zone-level maintenance mode, `redirect` (any zone plan) or `snippet` (Pro or above). Defaults to `none`, so nothing changes until you configure it.
7. **`bin/deploy-production` is now `bin/deploy-production.ts`** (TypeScript, run through `tsx`). Delete the old executable. Same options plus `--local`.
8. **Migrations declare `compatibility`** — `expand` (default), `contract` (requires `safeSince`) or `breaking` — and that decides when they run: expand before the deploy, contract after it, breaking inside a maintenance window. Existing migrations need no change; they default to `expand`, which is what they already were.
9. **`npm run deploy:preview` is now `bin/deploy-pipeline.ts`**, the same sequence CI runs. New `npm run deploy:ci` for CI (adds `--skip-build`).
10. **Production deploys require a tag.** In `workers-builds` / `external-ci` mode a push to the deployment branch with no `vX.Y.Z` tag deploys nothing.
11. **New `migration_journal` table**, created automatically as bookkeeping (not a migration), plus `npm run db -- journal`. New CLI endpoints `/api/cli/migrations/pending`, `/api/cli/migrations/journal`, `/api/cli/schema`, `/api/cli/deploy-report`.
12. **`config.email.deployReportsTo`** in `src/config.ts`: where a failed deploy reports itself. Empty disables it.
13. **New `login_events` table and a cron that prunes it.** Migration `0004_login_events` (additive). `POST /api/auth/sign-in/*` now records every attempt, successful or failed, with IP, user agent and country. New `npm run db -- logins`, new CLI endpoint `/api/cli/login-events`, new `[env.*.triggers] crons` in `wrangler.toml` and a `scheduled` handler in `src/worker/scheduled.ts`. Retention is `AUTH_LOG_RETENTION_DAYS` (default 90) — IPs are personal data.
14. **The Worker entry is now an object, not the Hono app.** `export default { fetch, scheduled }`; the app is also exported as the named `app` for tests. Anything doing `import app from "./worker"` and calling `app.request()` must switch to `import { app }`.
15. **New `MAINTENANCE` Worker var** (`src/worker/middleware/maintenance.ts`): takes the app out of service in place, with a 503 shaped by the `Accept` header. The deploy sets it around a `breaking` migration; `/api/` and `/api/cli/*` stay reachable.
16. **New client interceptor** (`src/react-app/lib/http/maintenance.ts` + `MaintenanceBanner` in `components/http/HttpLayerUi.tsx`, installed in `main.tsx`): patches global `fetch`, holds same-origin requests caught by either maintenance mechanism — the var's 503, or the zone redirect, which reaches `fetch` as a network error — and replays them once the app returns. Concurrent calls share one polling loop. It polls the new **`GET /api/ping`**, which must stay subject to maintenance: `/api/` is exempt, so it cannot tell a recovery from a window. Identical held reads (GET/HEAD, same URL and headers) are replayed once and share the response; writes are never merged.
17. **The `snippet` maintenance mechanism is removed.** `maintenance.mechanism` is now `redirect` or `none`. Snippets need a Pro zone and the `MAINTENANCE` var covers the planned case better; the zone redirect remains the emergency tool.
18. **CI deploys can be switched off with `mode: "manual"`.** New `bin/ci-deploy-guard.ts`, the first step of a CI deploy job: ends the job green when the mode is `manual`. `deploy-pipeline` checks the same in CI. After a local deploy (`manual` or `--local`), the tag is pushed with `-o ci.skip`. See `docs/DEPLOYMENT.md`, *Switching CI deploys off*.
19. **New `docs/MECHANISMS.md`**: what the starter provides and why, so the README can stay an introduction.
20. **New projects start at version `0.0.1`** (pre-alpha), not `1.0.0`. The first `deploy:production` releases whatever `package.json` says, unbumped; later ones bump the latest tag, unless `package.json` is ahead of it, which means the version was set by hand and is released as-is.
21. **Fixed:** `getApiBaseUrl` now loads `.env.<environment>` itself. Callers that had not gone through `connectToDatabase` first silently used the placeholder URL from `src/config.ts`.
22. **A global HTTP layer** (`src/react-app/lib/http/`, installed by `installHttpLayer()` in `main.tsx`; see `docs/MECHANISMS.md`, *The HTTP layer*). It wraps the maintenance interceptor. **Lost connections and maintenance are ridden out for every same-origin request**, whether or not its caller knows the layer: requests are held and sent again in order, writes included, each write with a stable `Idempotency-Key`. **Error responses are handled only for `/api/` calls that opt in** with a `handles` key that is not `null` (`RequestInit.handles`: `number[]`, `"all"` or `null`; `0` = network failure): a toast with the server's message, a re-check of the Better Auth session on 401, and then **the call rejects with `HandledHttpError`** instead of resolving with the error response. The new `http()` (`import { http } from "@/lib/http"`) is `fetch` with `handles` defaulting to `[]`. New versions open a dialog, then a banner and a full page load on the next navigation.
23. **One error shape for every Worker error response** (`ApiErrorBody` in the new `src/shared/http-contract.ts`): `{ error, code?, level?, requestId?, debug? }`, `debug` outside production only. New `AppError` and `fail()` (`src/worker/lib/errors.ts`) take a user-facing message and a separate `log` message; `app.onError` and `app.notFound` now answer in that shape, so an unknown `/api/` route is a JSON 404 and an unexpected exception a generic 500 whose cause is only logged. `authMiddleware`'s 401 is now `{ error, code: "unauthenticated" }`, the sign-up refusal `{ error, code: "signups_disabled" }`, and an exception inside Better Auth reaches `app.onError` instead of returning `{ error: "Authentication error", message }` (which exposed the message in production).
24. **New `versionMiddleware`**, first in the chain: every response carries `X-App-Version`, every request gets a `requestId` (the `cf-ray`, or a UUID locally) in the context. The browser sends `X-Client-Version` on API requests (see 45 for refusing incompatible ones).
25. **New `POST /api/client-errors`**: browser errors written to the Worker logs (`source: "client"`). Same-origin, size-capped, rate-limited per IP (optional `CLIENT_ERRORS_RATE_LIMITER` Rate Limiting binding, otherwise a per-isolate budget), always 204, nothing stored. `config.http.reportClientErrors` (new, default `true`) turns the browser side off.
26. **New `src/react-app/lib/i18n.ts`**: the starter's own UI strings under stable keys with English defaults, translated through `setTranslator()` or `overrideMessages()`. No i18n library is added.
27. **Moved:** `src/react-app/lib/maintenance.ts` → `src/react-app/lib/http/maintenance.ts`; `src/react-app/components/MaintenanceOverlay.tsx` is replaced by `MaintenanceBanner` in `src/react-app/components/http/HttpLayerUi.tsx`. `MAINTENANCE_HEADER` now lives in `src/shared/http-contract.ts` (still re-exported by the Worker middleware).
28. **Demo mode** (`src/worker/middleware/demo.ts`, new `src/react-app/lib/demo.ts`): the `DEMO_MODE` Worker secret makes a deployment read-only (every `/api/*` write refused with 403 `demo_read_only`, except sign-in/out, client error reports and `/api/cli/`), turns the email adapter into a no-op, and makes the sign-in form offer `DEMO_EMAIL` / `DEMO_PASSWORD` from the new `GET /api/demo` (404 outside demo mode). The Google button and the sign-up / forgot-password links are hidden in demo mode. Off unless the secret is set.
29. **Sign-in rate limit.** New optional `AUTH_RATE_LIMITER` Rate Limiting binding: `POST /api/auth/*` beyond 10 per IP per minute gets a 429 with `Retry-After`. `wrangler.toml` now declares it and `CLIENT_ERRORS_RATE_LIMITER` under `[env.preview]` and `[env.production]` (namespace ids `1001` / `1002`, which must be unique per Cloudflare account).
30. **New `failForAuthClient()`** in `src/worker/lib/errors.ts`: the `ApiErrorBody` plus the same text in `message`, which is the field Better Auth's client reads. Used for refusals on `/api/auth/` (sign-up disabled, demo, rate limit), so its forms show them.
31. **Fixed: users created with `npm run auth create-user` could not sign in.** Their credential account had a random `accountId`; Better Auth requires `accountId = userId` for email/password. The CLI now writes it correctly, and the new data-only migration `0005_credential_account_ids` (`expand`) repairs existing rows.
32. **Fixed: expired `sessions` and `verifications` were never deleted.** Better Auth removes an expired session only when it is used again. The cron in `src/worker/scheduled.ts` now prunes both (`src/worker/lib/expired-auth-rows.ts`).
33. **Fixed: the profile page reported "Name updated successfully" when the update failed.** Better Auth's client returns failures in `error` instead of throwing; the handler now checks it.
34. **Build-time overrides for a deployment that is not the repository's own:** `D1_DATABASE_ID` replaces the `DB` binding's `database_id` in the build (and `bin/db.ts` then addresses the database by name, for Time Travel), and `APP_VERSION_FROM=starter` makes the build report `starter.version`. Both are build variables (`sync-build-vars`), never Worker secrets.
35. **`sync-secrets` no longer pushes `DEPLOY_*` keys** (`DEPLOY_HOOK_URL`, `DEPLOY_MODE`, …) as Worker secrets; they are deploy settings.
36. **New `.github/workflows/demo.yml`**: calls the `DEMO_DEPLOY_HOOK_URL` deploy hook when a release is published. It does nothing without that secret — delete it if you prefer.
37. **Fixed: the update banner was hidden under `TopBar`**, which is fixed to the viewport. The banner is now fixed at the top and publishes its height as `--app-banner-h`, by which `body` (`index.css`) and the TopBar shell are offset. A fixed layout of your own should offset by it too.
38. **Auth emails are sent in the background** (`sendInBackground` in `src/worker/middleware/auth.ts`). Better Auth awaited the password-reset and verification sends only for addresses with an account, so the response time told a caller which addresses exist. A failed send is now logged (`[EMAIL] … email failed`, without the address) instead of failing the request, so the user is no longer told about it.
39. **`auth delete-user` refuses to run without a terminal unless given `--yes`** (new; `--force` still works) and exits 1. It used to print the prompt and exit 0 without deleting anything.
40. **The CLI reads `.env.<env>` from the project directory**, not the working directory, so `bin/auth … --env preview` works from anywhere (e.g. a monorepo root).
41. **New `type-check` script (`tsc -b`)**, used by CI. The CI step `npx tsc --noEmit` ran against the solution-style root `tsconfig.json` and checked no files. `src/config.ts` is now part of `tsconfig.worker.json`.
42. **Tests no longer hard-code the starter's tables and migrations**, so adding a migration does not break the suite; the drift test also compares column types, defaults, indexes and foreign keys (new `test/support/schema-structure.ts`); a wrong-password sign-in can be tested (`vitest.config.ts` ignores the one stray Better Auth rejection behind its 401). The `[AUTH] Environment` line is logged once per isolate.
43. **Fixed: `components/ui/resizable.tsx` with react-resizable-panels 4.** The separator of a horizontal group was drawn as a full-width bar that collapsed the panels.
44. **Offline support** (`src/react-app/lib/http/connectivity.ts`): offline handlers (`http.addOfflineHandler`) answer requests from local data while the server cannot be reached, marked `X-Offline: 1`; requests no handler answers wait in line without being sent, and only the oldest is tried; the browser's `offline` event takes the app offline at once and its `online` event brings the next attempt forward; `http.online`, `http.state`, `http.subscribe()` and the `app:online` / `app:offline` / `app:maintenance` window events report the state, `app:online` only once everything held has been answered; `http.beforeReconnect()` hooks run before held requests are sent (an outbox first). `installHttpLayer({ exclude })` leaves chosen paths alone; `installHttpLayer({ ui, onError })` turns parts of the default UI off. While requests are held (offline, or a maintenance window), **the page is blocked**: dimmed, and every other child of `<body>` made `inert` — no clicks, no focus — with focus on *Try now*; `ui.blockWith` shows it as a banner (default) or a centred dialog. Offline with every request answered locally does not block; a new version never does. The lost-connection dialog and `MaintenanceOverlay` are replaced by `components/http/HttpLayerUi.tsx` (`<HttpLayerUi />` in `main.tsx`), rendered into its own `#http-layer` element; it publishes the banners' height as `--app-banner-h`, by which `body`, `TopBar` and `AuthOverlay` are offset. `MaintenanceState` gains `waiting`, and a request held by maintenance now honours its abort signal.
45. **Soft and hard updates, decided by the version number.** Within a major (before 1.0.0: within a minor), an update is *soft*: after *Postpone*, the banner counts down `config.http.updateGraceMinutes` (new, default `10`) and the tab reloads when it runs out; in the last minute the countdown is replaced by "N seconds left before the update. Save any pending changes now!". Across a major, in either direction, it is *hard*: the update dialog shows without *Postpone*, replacing any postponed update, and the Worker answers API requests whose `X-Client-Version` is a major away with a 426 `{ code: "client_incompatible" }` before running them — except error reports and requests that do not say their version. New in `src/shared/http-contract.ts`: `CLIENT_INCOMPATIBLE_CODE`, `compatibilityLine()`, `isBreakingChange()`. `UpdateStatus` gains `required`, `UpdateState` gains `deadline`; new `requireUpdate()`. i18n: `update.postponed` now takes `{app}` and `{minutes}`, `update.bannerAction` is "Update now"; new `update.bannerCountdown`, `update.bannerSoon`, `update.requiredTitle`, `update.requiredBody`.

### Required actions

- Switch to Node 24.22.1 (`nvm install 24.22.1`), update `.nvmrc`, `engines`, and any Dockerfile/CI Node version. Reinstall dependencies.
- Take the starter-owned change in `docs/`; merge `vite.config.ts`, `package.json` (`engines`, `@types/node`, new `smol-toml` devDependency), `AGENTS.md`, `README.md`.
- **If you use Durable Objects, keep yours.** Only remove `ExampleCounter` if you never renamed it. Removing a deployed DO class needs a new `[[migrations]]` tag with `deleted_classes`; dropping the block outright is only safe before the first deploy.
- **If you declare DO bindings at the top level only**, move them under each `[env.*]`: the new warning will tell you. They worked before by inheritance from the flat config, which is not how `wrangler` itself behaves.
- Optional, to use maintenance mode: set `maintenance.mechanism`, `zoneId` and `redirectTo` in `deploy.config.ts`, and issue an API token with **zone** rule permissions (the Workers-scoped token from `bin/init` is not enough).
- Take the starter-owned changes in `bin/` (new: `deploy-pipeline.ts`, `deploy-production.ts`, `maintenance.ts`, `lib/deploy-config.ts`; deleted: `deploy-production`), `src/worker/db/migrations/`, `src/worker/db/schema-snapshot.ts`, `src/shared/migration-types.ts`, `src/cli/utils/db.ts`; merge `package.json` scripts, `src/config.ts`, `src/worker/routes/cli.ts`, `tsconfig.cli.json`.
- **Do not take the starter's `version: "0.0.1"`** when merging `package.json`: the top-level `version` is your project's.
- Set `deployConfig.mode`. It defaults to `manual`, which behaves like 3.2.0 except for the migration ordering.
- If you deploy from your own CI, add `node bin/ci-deploy-guard.ts || { [ $? -eq 78 ] && exit 0; exit 1; }` as the first step of each deploy job, so `mode: "manual"` can switch it off.
- Read the expand/contract section of `docs/DEPLOYMENT.md` before writing the next migration that drops anything.
- If you already have a `scheduled` handler or cron triggers, merge rather than replace them; if you do not want the sign-in log, drop the migration, the handler and the `[env.*.triggers]` blocks together.
- Mention the sign-in log in your privacy notice: it stores IP addresses.
- **Take `src/react-app/lib/http/`, `components/http/`, `lib/i18n.ts`, `src/shared/http-contract.ts`, `src/worker/lib/errors.ts`, `src/worker/middleware/version.ts` and `src/worker/routes/client-errors.ts`**; merge `main.tsx`, `src/worker/index.ts` (`versionMiddleware` first, `onError`, `notFound`, the client-errors route), `src/worker/types/context.ts` / `env.ts`, `src/config.ts` (`http`). Update imports of the two moved files.
- **Existing `fetch("/api/…")` calls keep their statuses**, but are now held through lost connections and maintenance instead of failing at once. Code (or a library) with an offline strategy of its own should be listed in `installHttpLayer({ exclude })`, or pass `handles: "all"`. Move your calls to `http()` one by one. For each call you move: an `if (!res.ok)` block that shows a message never runs any more (the layer has shown it and rejected); delete it. A `catch` that shows `error.message` would show it twice: skip `HandledHttpError` (`if (!isHandledHttpError(error)) …`), or drop the catch and keep only the `finally`. Where the code relies on reading a 4xx response (a 404 meaning "empty", a 409 meaning "taken"), add `handles: [404]` etc. to that call — otherwise it gets a toast and a rejection. Endpoints where a repeated write would do harm should deduplicate on `Idempotency-Key`, since lost connections now retry writes automatically.
- **Have your handlers return errors through `AppError` / `fail()`**, with a message written for the user and the cause in `log`. A plain `c.json({ error }, 4xx)` still works (the client shows `error`), but loses `code`, `requestId` and the log line.
- If your app already uses `/api/client-errors`, `X-App-Version`, `X-Client-Version` or a global `onError`, reconcile them first.
- Take the `[[env.*.ratelimits]]` blocks from `wrangler.toml` (`AUTH_RATE_LIMITER`, `CLIENT_ERRORS_RATE_LIMITER`). If another Worker in the same Cloudflare account already uses namespace ids `1001` / `1002`, pick others.
- Take `src/worker/middleware/demo.ts`, `src/react-app/lib/demo.ts`, `src/worker/lib/expired-auth-rows.ts` and migration `0005_credential_account_ids`; merge `src/worker/index.ts` (demo middleware after maintenance, the auth rate limit, `/api/demo`), `src/worker/scheduled.ts`, `src/worker/routes/cli.ts`, `src/worker/adapters/email/index.ts`, `LoginForm.tsx` and `Profile.tsx`. Run the migrations: users created by the CLI before this release can then sign in.
- If you translated the `update.*` strings, revise `update.postponed` and `update.bannerAction`, and add the four new keys. From now on, a major release reloads every open tab at once, unsaved work and all: release an API change older tabs cannot use with `--major`, and only that.
- Optional, for a non-English UI: translate the starter's strings with `overrideMessages()` or `setTranslator()` before `installHttpLayer()`.
- Scripts that call `auth delete-user` without a terminal must pass `--yes`. If your drift test now fails, your baseline mirror really differs from your migrations (types, defaults, indexes or foreign keys): fix `baseline.ts`.
- Verify: `npm run type-check`, `npm run lint`, `npm test`, `npm run build:production`, then check `dist/<name>/wrangler.json` has your production `name`, `vars` and bindings. `npm run maintenance -- status --env production` should report the configured mechanism.

---

## 3.2.0 — 2026-10-23

Versioned releases, build-variable sync for Cloudflare Workers Builds, and **database migrations on every deploy**. **No schema change.** The deploy commands behave differently, so read the breaking changes.

### Breaking changes

1. **`npm run deploy:production` is now `bin/deploy-production`.** It must run from a clean `main` that equals `origin/main`, bumps `package.json` (patch by default; `--minor`, `--major`, `--version vX.Y.Z`), commits `Release vX.Y.Z`, deploys, then pushes `main` and an annotated `vX.Y.Z` tag. `--dry-run` shows the plan; `--release-only` only bumps/tags/pushes. **Never run it without the owner's approval.** `npm run release:production` is the `--release-only` shortcut.
2. **Migrations run on every deploy** (`deploy:preview`, `deploy:production`), after `wrangler deploy`, through the deployed Worker (`db migrate --safe --wait-for-deploy`). The new code is therefore live before the schema changes: write migrations additive and backward-compatible. A migration failure makes the deploy command exit non-zero with the new code still live.
3. **`db migrate` is idempotent:** it lists pending migrations first and does nothing (no backup, no write) when none are pending. `--safe` now also prints the D1 Time Travel bookmark on remote D1, and skips the backup file in CI (ephemeral disk). New flag `--wait-for-deploy`.
4. **New build-time constants** `__APP_VERSION__` / `__APP_COMMIT__` (Vite `define`), exposed as `APP_VERSION` / `APP_COMMIT` from `src/shared/app-version.ts`, and as `version` / `commit` in `GET /api/`. `tsconfig.app.json` and `tsconfig.worker.json` now include `src/shared`; `tsconfig.node.json` includes `bin/lib/build-info.ts`.
5. `bin/sync-secrets.ts` no longer syncs `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` to the Worker.
6. The loose `deploy` script (`wrangler deploy`) is removed: it deployed whatever was in `dist/` with no environment, secrets, version or migrations. Use `deploy:preview` / `deploy:production`. Remove it from your `package.json` too if you merged this release.

### Required actions

- Take the starter-owned changes in `bin/` (new: `deploy-production`, `sync-build-vars.ts`, `lib/build-info.ts`), `src/cli/utils/db.ts`, `src/shared/`, `docs/` (new: `DEPLOYMENT.md`); merge `package.json` (scripts `deploy:preview`, `deploy:production`, `release:production`, `sync-build-vars`), `vite.config.ts` (the `resolveBuildInfo` import and the `define` block), `src/worker/index.ts` (`/api/` returns `version` and `commit`), `tsconfig*.json`, `AGENTS.md`.
- Make sure `bin/deploy-production` is executable (`chmod +x`).
- Set a real, additive-only migration discipline (see `docs/DEPLOYMENT.md`).
- Optional, for Workers Builds: create a user API token (*Workers Builds Configuration: Edit*, *Workers Scripts: Read*), put `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in `.env.setup.local`, and follow `docs/DEPLOYMENT.md`.
- Existing git tags `vX.Y.Z` unrelated to `package.json` `version` make the first run refuse (the version must match the tag on `HEAD`, and the next version is derived from the latest tag): align `package.json` or the tags first.
- Verify: `npx tsc -b`, `npm test`, `npm run build`, `bin/deploy-production --dry-run`, `npm run sync-build-vars -- production --dry-run`.

---

## 3.1.0 — 2026-10-19

Whole-database backup and restore on every supported database, a MySQL foreign-key fix, and a dependency audit. **No schema change on D1/SQLite/PostgreSQL.** Small required actions below.

### Breaking changes

1. **`db:backup`, `db:restore` and `migrate --safe` are database-agnostic.** They go through the Worker (`GET /api/cli/backup/*`, `POST /api/cli/restore/*`, protected by `CLI_API_KEY`) instead of `wrangler d1 export/execute`, so the dev server must be running for `local`, and the Worker must be deployed (with the new routes) for remote environments.
2. **New backup format:** `*.backup.jsonl` (JSON Lines: header with the applied migrations, rows per table in dependency order, end record with counts). It covers **every table** (auth and your own). Old `.sql` backups are not read by `db:restore`; restore them manually with `wrangler d1 execute <db> --file <backup>.sql [--remote]`.
3. **Restore rules:** the target must be at the same migration level as the backup (a fresh, unmigrated database is migrated first); contents are replaced table by table, **not atomically**, so a safety backup of the current data is taken first. New flags: `--yes` (required for remote environments in non-interactive shells), `--no-safety-backup`. Restoring across database kinds (for example D1 to PostgreSQL) is best-effort.
4. **MySQL foreign keys:** `0001_initial` and the baseline declared `accounts.userId` and `sessions.userId` as inline `references`, which MySQL silently ignores, so MySQL installs from 3.0.0 have no foreign key and no cascade on those columns. They are now table constraints (`accounts_userId_fk`, `sessions_userId_fk`). D1 and PostgreSQL were unaffected.
5. `tsconfig.cli.json` is new and `tsc -b` now type-checks `bin/` and `src/cli/`. `package-lock.json` was refreshed with `npm audit fix` (0 vulnerabilities).

### Required actions

- Take the starter-owned changes in `bin/`, `src/cli/`, `src/worker/db/backup.ts`, `src/worker/routes/cli.ts`, `test/support/`, `tsconfig*.json`, `docs/`; merge `src/worker/db/migrations/{baseline,incremental/0001_initial}.ts`, `test/*.test.ts` and `package.json` carefully.
- **MySQL installs created with 3.0.0 only:** add the missing constraints once (remove orphan rows first if any):
  ```sql
  DELETE FROM accounts WHERE userId NOT IN (SELECT id FROM users);
  DELETE FROM sessions WHERE userId NOT IN (SELECT id FROM users);
  ALTER TABLE accounts ADD CONSTRAINT accounts_userId_fk FOREIGN KEY (userId) REFERENCES users (id) ON DELETE CASCADE;
  ALTER TABLE sessions ADD CONSTRAINT sessions_userId_fk FOREIGN KEY (userId) REFERENCES users (id) ON DELETE CASCADE;
  ```
  (Do not edit the applied migration for other installs: the schema-drift test compares baseline and incrementals, and both now carry the constraints for new databases.)
- Deploy the Worker **before** running `db:backup:<env>` against a remote environment.
- Verify: `npx tsc -b`, `npm test`, `npm run test:db`, then `npm run db:backup` and `npm run db:restore:latest` locally.

### Known limits

Restore is not atomic. Self-referencing and cyclic foreign keys are not ordered automatically. Backups of a database that is being written to may be inconsistent. Very large databases are better served by the provider's native backups. Windows is not supported.

---

## 3.0.1 — 2026-10-19

Documentation only. **No required actions.** `AGENTS.md`, `docs/DATABASES.md` and the skill now state that the portability rules (D1 has no transactions, MySQL has no `RETURNING`, ...) apply to **starter-owned** database code only; project code may use anything its chosen database supports. Take the doc changes if you want them, then set `starter.version`.

---

## 3.0.0 — 2026-10-19

Database layer rewrite: **database-agnostic migrations, seeds, types and tests** (D1/SQLite, PostgreSQL, MySQL). You may upgrade **straight from 1.x or 2.x to 3.0.0**: skip the database stage of 2.0.0 (the SQL migration `0003`) and the whole 2.1.0 entry; this entry supersedes them. Apply the other 2.0.0 stages first if the project predates them.

### Breaking changes

1. **Migrations are TypeScript now**, in `src/worker/db/migrations/` (portable Kysely schema builder), run by the Kysely `Migrator` **inside the Worker** (`POST /api/cli/migrate`). The `migrations/*.sql` directory and `wrangler d1 migrations` are no longer used. New databases run one **baseline**; existing ones run **incremental** migrations. State lives in `kysely_migration`.
2. **Existing D1 databases are adopted automatically**: if the legacy `d1_migrations` table exists, each migration whose `legacyName` is listed there is marked applied. The legacy table is left untouched. The runner **refuses to proceed** if the legacy table matches no known migration (add `legacyName`s, see below).
3. **Project-owned SQL migrations must be converted** (see stage 2). Anything the project added under `migrations/` (new tables, columns) has to become a TypeScript incremental migration *and* be mirrored in `baseline.ts`.
4. `src/worker/db.ts` became the folder `src/worker/db/` (imports of `../db` still resolve). New exports: `databaseKind`, `dbNow()`, `dbBool()`, `toIso()`, `ignoreConflict()`. `databaseKind` feeds Better Auth (`type`) and the migration column types.
5. **Starter-owned database code is portable** (`docs/DATABASES.md`); project code is **not** required to be. Only one thing is needed in project code: writes to the auth tables (`users`, `accounts`, ...) must produce values that match the column types (see the stage 1 note); new databases now have real datetime/boolean columns.
6. **Types:** `createdAt`/`updatedAt`/`expiresAt` are `Timestamp` (`Date | string`), `emailVerified` is `DbBoolean`, `role`/`emailVerified` are `Generated`. The CLI API now returns ISO strings and boolean `emailVerified`. (Old D1 rows can hold epoch numbers written by the previous CLI and ISO strings written by Better Auth; `toIso()` handles both.)
7. **Seeds are TypeScript**, registered in `src/worker/db/seeds/index.ts` (`seeds/*.sql` and the `seeds/` directory are gone). `db:seed --file` takes a seed name.
8. **Tooling:** `db:migrate`, `db:migrations:list` and `db:seed` call the Worker (CLI_API_KEY). **Local development migrates automatically** on the first API request, so the Playwright `webServer` no longer runs `db:migrate`. (3.0.0 only: `db:backup`/`db:restore` stayed D1-only; they became database-agnostic in 3.1.0.)
9. **Tests:** Vitest has two projects (`worker`, `cross-db`); new devDependencies `mysql2`, `pg`, `@types/pg`, `@electric-sql/pglite`; new `docker-compose.test.yml`, scripts `test:db:up|down`, `test:db`; CI runs PostgreSQL and MySQL services. `test/apply-migrations.ts` now uses the runner (no `readD1Migrations`).

### Required actions (in this order)

**Stage 1 — Take the new database layer**
- Take `src/worker/db/**`, `src/worker/types/database.ts` (keep any project tables you added, in `Database`), `src/worker/routes/cli.ts`, `src/worker/middleware/auth.ts` (`type: databaseKind`), the auto-migrate middleware in `src/worker/index.ts`, `bin/db.ts`, `src/cli/utils/db.ts`, the new `package.json` scripts/devDependencies.
- In project code that writes to the auth tables, replace `Date.now()` timestamps with `dbNow()` and `emailVerified: 1/0` with `dbBool(...)` (or equivalents for your database). Project code on other tables needs no change. Reinstall; fix type fallout.

**Stage 2 — Convert project migrations and seeds**
- For every project-owned `migrations/NNNN_name.sql`: create `src/worker/db/migrations/incremental/NNNN_name.ts` (factory `(kind) => ({ legacyName: "NNNN_name", up })`, using the schema builder and `columnTypes(kind)`), register it in `migrations/index.ts`. Starter migrations already carry their `legacyName`s; **use the exact SQL file name without `.sql`** for yours (check `select name from d1_migrations`).
- Mirror every project table/column in `baseline.ts` and append the new migration names to its `squashes`.
- Convert `seeds/*.sql` to idempotent TypeScript seeds (`ignoreConflict`) and register them.
- Delete `migrations/` and `seeds/`. Run `npm test`: the drift test must pass (baseline == incrementals).

**Stage 3 — Existing databases**
- Back up (`db:backup:<env>`), deploy, then `npm run db:migrate:<env>:safe`. Check `npm run db:migrations:list:<env>`: every migration should show as applied and no error about unmatched legacy names. Do preview first, production last.

**Stage 4 — Tests and CI**
- Take `vitest.config.ts`, `test/`, `docker-compose.test.yml`, the CI changes, and the Playwright change. Run `npm run test:db:up && npm run test:db` once.

### Verify
Standard verification, plus `npm run test:db` (needs Docker), the local dev server starting on an empty checkout (auto-migrate), and `db:migrations:list` on each remote environment.

---

## 2.1.0 — 2026-10-19

Small release; one stage. Requires 2.0.0 first.

### Breaking changes

1. **Database connections are created in one place:** new `src/worker/db.ts` exports `createDb(env)`. `src/worker/utils/db.ts` (`requireDb`) was removed. Any project route that imported `requireDb` or builds `new Kysely({ dialect: new D1Dialect(...) })` inline keeps working only if it is updated.
2. `src/worker/types/database.ts`: the auth tables are now `AuthDatabase`; `Database extends AuthDatabase` is where project tables go. Code importing `Database` is unaffected.

### Required actions
- Take `src/worker/db.ts`; replace `requireDb(c)` / inline Kysely construction in project routes with `createDb(c.env)`; remove the now-unused `kysely`/`kysely-d1` imports there.
- In `database.ts`, rename the existing auth interface to `AuthDatabase` and add `export interface Database extends AuthDatabase {}`; move any project tables you added into `Database` (or an interface it extends).
- Optional: read `docs/DATABASES.md` if the project uses, or plans to use, another database or a provider API.

### Verify
Standard verification.

---

## 2.0.0 — 2026-10-19

First versioned release. Baseline for this entry is the unversioned `main` as of 2026-07-03 (commit `5d89c05`, tag `v1.0.0`). Large release; **upgrade in the stages below**.

### Breaking changes

1. **Node.js 26 required** (`.nvmrc`, `engines.node: ">=26 <27"`, `engine-strict`). CI uses `.nvmrc`.
2. **`BETTER_AUTH_SECRET` is now required in preview and production.** Auth throws without it. Previously Better Auth could silently use a public default secret. **Side effect:** changing the secret invalidates existing sessions and verification/reset tokens (users must sign in again).
3. **Database:** new migration `0003_account_token_columns.sql` (adds `accounts.idToken`, `accounts.refreshTokenExpiresAt`) required by Better Auth 1.7. Auth fails with "Database schema mismatch" until applied. `verifications` TS type now uses `value` (was `token`).
4. **Email was restructured into adapters.**
   - Binding renamed `SEND_EMAIL` → `EMAIL` (`wrangler.toml`, `vite.config.ts`, `AppEnv`). It uses the object API: `env.EMAIL.send({ from, to, subject, text, html })`.
   - Removed env vars `EMAIL_PROVIDER` and `EMAIL_API_KEY`. Provider is now `config.email.provider` in `src/config.ts` (replaces `config.email.defaultProvider`). **The built-in third-party provider from 1.0.0 (Resend) was removed**; the only shipped adapter is Cloudflare. Projects that used it must re-create it as a custom adapter (a complete example is in `docs/EMAIL.md`) and keep their API key secret (rename `EMAIL_API_KEY` to the adapter's own name).
   - `src/worker/utils/email.ts` removed; use `src/worker/adapters/email/`. The sender method was renamed `sendVerificationEmail` → `sendEmail`. The `resend` npm dependency was removed.
   - `vite.config.ts` injects the `send_email` binding only if `wrangler.toml` declares it.
5. **API routes were split out of `src/worker/index.ts`** into `src/worker/routes/` (`cli.ts`, `profile.ts`, `example-counter.ts`) mounted with `app.route()`. Projects that added handlers to `index.ts` should move them to their own `routes/*.ts` file.
6. **Base URL fallbacks moved** from `getBaseURL()` in `middleware/auth.ts` to `config.baseUrls` in `src/config.ts` (`npm run init` updates them). Projects that edited `getBaseURL` must move their URLs to `config.baseUrls`.
7. **The `*` catch-all route now renders a public 404 page** (`pages/NotFound.tsx`) instead of the protected Home. Add explicit routes for any deep link that relied on the old fallback.
8. **Durable Object example added**: top-level `[[durable_objects.bindings]]` (`EXAMPLE_COUNTER`) and `[[migrations]]` tag `v1` in `wrangler.toml`, class `ExampleCounter` exported from the Worker entry. Projects with their own DO migrations must keep their own tag history (never reuse or edit a deployed tag); the example can be deleted (see `docs/VITE_CLOUDFLARE_BRIDGE.md`) as long as binding, migration entry and export are removed together *before first deploy*.
9. **`npm run cf-typegen` now runs `wrangler types --env-file .env.example`** so `worker-configuration.d.ts` no longer embeds a developer's local `.env.local` keys. Regenerate that file after upgrading.
10. **Dependencies**: all bumped to current majors (React 19.2, Vite 8.2, Vitest 5, Better Auth 1.7, Zod 4, TypeScript 6, ESLint 10, Tailwind 4). Removed: `resend`, `@tanstack/react-table`, `@opentelemetry/api`. Added (dev): `vitest`, `@cloudflare/vitest-plugin`, `@playwright/test`.

### Required actions (in this order)

**Stage 1 — Runtime and dependencies**
- Switch to Node 26 (`nvm install 26`), update `.nvmrc`, `engines`, any Dockerfile/CI Node version.
- Merge the starter's `package.json` dependency changes, reinstall, fix type/lint fallout. Verify.

**Stage 2 — Database**
- Add `migrations/0003_account_token_columns.sql` (renumber if taken), update `src/worker/types/database.ts` (`accounts.idToken`, `accounts.refreshTokenExpiresAt`, `verifications.value`).
- `db:migrate` locally, then preview, then production, before deploying Stage 3+ code. Verify sign-up/sign-in locally.

**Stage 3 — Auth secret**
- Generate a distinct value per environment (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`) and set `BETTER_AUTH_SECRET` in `.env.preview` and `.env.production` (and optionally `.env.local`). Take the `secret` / guard change in `middleware/auth.ts`, the `sync-secrets` check, and the env templates.
- Warn the user that sessions will be reset on first deploy.

**Stage 4 — Email adapters**
- Take `src/worker/adapters/email/`, `utils/html-to-text.ts`, the `auth.ts` import change, `config.email.provider`, `AppEnv` changes.
- `wrangler.toml` (all three `[[send_email]]` blocks): `name = "EMAIL"`. Remove `EMAIL_PROVIDER` from `[vars]`. Delete `EMAIL_PROVIDER`/`EMAIL_API_KEY` from `.env.*` files; if the project used the old third-party provider, create a custom adapter from the `docs/EMAIL.md` example and set `config.email.provider` to it.
- Any custom code calling `sendVerificationEmail` or `createEmailSender(env)` must use `sendEmail`.

**Stage 5 — Structure, tests, CI**
- Move custom handlers out of `index.ts` into `routes/`; mount with `app.route()`. Adopt `config.baseUrls`.
- Add `vitest.config.ts`, `test/`, `playwright.config.ts`, `e2e/`, the `test`/`test:e2e` scripts, the CI jobs, `.gitignore` entries. Replace/rename the example DO as needed. Run `npm run cf-typegen`.
- Adopt the 404 route in `App.tsx`.

### Verify
Standard verification, plus: sign-up works locally; `npx wrangler deploy --dry-run` lists the `EMAIL` binding (Cloudflare provider) and your D1 database; `npm run db:migrations:list:production` shows no pending migration after migrating.

---

## Unversioned installs (before 1.0.0)

Projects created before this log have no `starter.version`. Identify the closest baseline by signature, then read the starter's git history from that point (`git log --oneline <commit>..v1.0.0`) and apply stages in order. Each row is a **breaking milestone** in the starter's history:

| Signature in the project | Milestone commit | What it changed |
|---|---|---|
| No `src/config.ts`, no auth | `1983da3` (2025-12-09) | Auth, D1, CLI and app shell introduced |
| No `bin/db.ts`, `db:*` scripts missing | `972ee2d` (2026-04-23) | Database lifecycle CLI (migrate/backup/restore/seed) |
| Auth CLI logs in with admin email/password (`CLI_ADMIN_*`) | `ca39e43` (2026-04-23) | CLI now authenticates with shared `CLI_API_KEY` (set it in the Worker **and** `.env.*`) |
| `users` table without `role` | `67cb34e` (2026-04-23) | Role management; migration `0002_add_role.sql` |
| No `EMAIL_PROVIDER` | `d880748` (2026-04-26) | Multiple email providers, Cloudflare `send_email` binding |
| Deploys use `wrangler deploy --env` | `ba6ae19` (2026-05-13) | Flat `wrangler.json` model: per-env values baked by `vite.config.ts`; D1 naming convention; `docs/VITE_CLOUDFLARE_BRIDGE.md` |
| `vite` < 8 | `c72c970` (2026-06-14) | Vite 8 |
| `typescript` < 6, `react-router-dom` < 7, `zod` < 4 | `10dddcb`, `6b25a06` (2026-06-14) | TS 6, React Router 7, Zod 4, ESLint 10, SPA deep-link routing |
| `tailwind.config.*` present / `tailwindcss` < 4 | `9b86948` (2026-07-03) | Tailwind CSS v4 migration (PostCSS plugin, CSS-first config, shadcn classes) |
| Node < 22.15 | `86b583e` (2026-07-03) | Node ≥ 22.15 required |

Everything from `5d89c05` (2026-07-03) onward is covered by the 2.0.0 entry. For a milestone, inspect the exact change with `git show <commit> --stat` and `git diff <commit>^ <commit>` in the upstream clone, apply it with `--3way`, verify, commit, then continue to the next.

---

## Maintainer checklist (for each release)

1. Add an entry at the top of this log **if anything can break an existing install** (config keys, env vars, bindings, schema, scripts, runtime versions, file moves, behavior changes). List *Breaking changes* and ordered *Required actions*; split large releases into stages.
2. Release with the starter's own tooling: `npm run deploy:production -- --minor` (or `--patch` / `--major`; semver: major = breaking, minor = backwards-compatible features, patch = fixes). With `APP_VERSION_FROM=starter` in `.env.production` it bumps `starter.version` (never `version`, which stays `0.0.1`), waits for CI, tags `vX.Y.Z` (the upgrade procedure diffs between tags), promotes `release`, and waits for the demo to serve the new version. See `docs/DEPLOYMENT.md`, *The starter's own releases*.
3. Check the GitHub release: `deploy:production` publishes one for the tag, with this log's entry as its notes.
4. If a release is too large to apply in one go, say so and define the stages.
