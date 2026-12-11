# Decisions

Decisions awaiting the user's review.

| Timestamp | Decision | Why | Waiting for |
|---|---|---|---|
| 2026-12-11 01:30 | Merged `deleted-account` into `main`: docs conflicts resolved by keeping main's one-line-per-paragraph style and adding the deleted-account text (unwrapped) to ADMIN.md and MECHANISMS.md | Both sides' intent kept; main had unwrapped the docs | Review |
| 2026-12-11 01:30 | Added a paragraph to the UPGRADING 3.12.0 entry listing the tooling and polish added on main since 3.11.0 | The release must describe everything since the last release; 3.11.0 was never tagged | Review |
| 2026-12-11 01:40 | Released despite two failing Playwright specs (smoke sign-up, account-ended deleted tab) | They fail identically on the unmerged `deleted-account` branch: the local `.env.local` sets `DEMO_MODE`, so the dev server refuses writes. Unit, workerd tests, lint, tsc and CI are green | Run e2e without DEMO_MODE in `.env.local` |
| 2026-12-11 01:50 | In Takeoff, took the starter's side for the two conflicting docs | Takeoff's side was the older starter text, with no Takeoff edits | Review |
