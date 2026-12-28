import { expect, test, type Page } from "@playwright/test";
import { cli, cliKey, evidence, signedInUser } from "./support/accounts";

// A tab that is still open when its account is disabled or deleted lands on the
// public account page (?type=0 disabled, ?type=1 removed) instead of a
// "session expired" dialog. The account is changed the way an operator would:
// through the CLI API (x-api-key), so the tab learns it only from its own next request.
// The throwaway user's password is made here and never stored.

const spec = "account-ended";
const shot = (page: Page, step: string) => evidence(page, spec, step);

test.beforeEach(() => {
	test.skip(!cliKey, "CLI_API_KEY is not set in .env.local");
});

test("a deleted account's open tab is sent to the removed page on its next request", async ({ page, request }) => {
	const email = await signedInUser(request, page);
	await page.goto("/profile");
	await expect(page.getByLabel("Name")).toBeVisible();
	await shot(page, "01-signed-in-profile");

	const deleted = await request.delete(`/api/cli/users/${encodeURIComponent(email)}`, cli);
	expect(deleted.ok()).toBe(true);

	// The tab does what a user would: edits their name and saves. It may also notice by itself
	// first (Better Auth refetches the session now and then), which ends in the same place, so
	// a page that has already gone is fine here. The click is queued in the page and returns
	// at once: the expulsion navigates away, which destroys the context a Playwright click or
	// evaluate is waiting on (the request's promise never settles, by design).
	await (async () => {
		await page.getByLabel("Name").fill("Still here?", { timeout: 3_000 });
		await page.getByRole("button", { name: "Save changes" }).evaluate((button) => void setTimeout(() => (button as HTMLButtonElement).click(), 50), undefined, { timeout: 3_000 });
	})().catch(() => undefined);

	await expect(page).toHaveURL(/\/account-disabled\?type=1$/);
	await expect(page.getByText("Account removed", { exact: true })).toBeVisible();
	await expect(page.getByText("Your account has been removed.")).toBeVisible();
	await expect(page.getByText(/session has expired|session expired/i)).toHaveCount(0);
	await shot(page, "02-account-removed");

	// A reload stays on the page, and "Sign out" returns to the sign-in form.
	await page.reload();
	await expect(page.getByText("Account removed", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Sign out" }).click();
	await expect(page.getByRole("button", { name: "Sign In" })).toBeVisible();
	await shot(page, "03-back-at-sign-in");
});

test("a disabled account's open tab is sent to the disabled page, not the removed one", async ({ page, request }) => {
	const email = await signedInUser(request, page);
	await shot(page, "04-signed-in-home");

	const off = await request.put(`/api/cli/users/${encodeURIComponent(email)}/enabled`, { ...cli, data: { enabled: false } });
	expect(off.ok()).toBe(true);

	await page.reload();
	await expect(page).toHaveURL(/\/account-disabled\?type=0$/);
	await expect(page.getByText("Account disabled", { exact: true })).toBeVisible();
	await expect(page.getByText("Account removed", { exact: true })).toHaveCount(0);
	await shot(page, "05-account-disabled");

	// Disabled, then deleted: the same tab is now told the account is gone.
	const deleted = await request.delete(`/api/cli/users/${encodeURIComponent(email)}`, cli);
	expect(deleted.ok()).toBe(true);
	await page.goto("/");
	await expect(page).toHaveURL(/\/account-disabled\?type=1$/);
	await expect(page.getByText("Account removed", { exact: true })).toBeVisible();
	await shot(page, "06-disabled-then-removed");
});
