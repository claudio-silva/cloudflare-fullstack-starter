import { expect, test } from "@playwright/test";
import { cli, cliKey, evidence, signedInUser } from "./support/accounts";

// In demo mode every write is refused with 403 `demo_read_only`. The toast says so
// plainly: no "HTTP 403 · demo_read_only" line, which outside production the HTTP
// layer adds to other errors (D35). The dev server this suite runs against is a
// development build, which is exactly where the line used to show.
//
// When the server really is in demo mode (GET /api/demo answers) the refusal is the real
// one; otherwise the same answer is played back from the browser so the check still runs
// and nothing is deleted (the version header is what tells the HTTP layer the answer is the app's own).

const spec = "demo-toast";
const DEMO_REFUSAL = {
	error: "This is a read-only demo: changes are not saved.",
	code: "demo_read_only",
	level: "info",
	requestId: "e2e-ref-0001",
};

test.beforeEach(() => {
	test.skip(!cliKey, "CLI_API_KEY is not set in .env.local");
});

// The throwaway user is removed through the CLI API (which a demo server allows too), whether the test passed or not.
let email: string | undefined;
test.afterEach(async ({ request }) => {
	if (email) await request.delete(`/api/cli/users/${encodeURIComponent(email)}`, cli);
	email = undefined;
});

test("the demo's write refusal is a plain toast, with no technical detail", async ({ page, request }) => {
	const serverIsDemo = (await request.get("/api/demo")).ok();
	email = await signedInUser(request, page);
	await page.goto("/profile");
	await expect(page.getByLabel("Name")).toBeVisible();

	if (!serverIsDemo) {
		await page.route("**/api/profile", (route) => (route.request().method() === "DELETE" ? route.fulfill({ status: 403, json: DEMO_REFUSAL, headers: { "x-app-version": "e2e" } }) : route.continue()));
	}

	await page.getByRole("button", { name: "Delete account" }).click();
	await expect(page.getByText("Delete your account?")).toBeVisible();
	await evidence(page, spec, "01-delete-confirm");
	await page.getByRole("button", { name: "Delete", exact: true }).click();

	const toast = page.locator("[data-sonner-toast]");
	await expect(toast).toContainText("read-only demo");
	await expect(toast).not.toContainText(/HTTP 403|demo_read_only|Reference/);
	await expect(toast.locator("[data-description]")).toHaveCount(0);
	// Settled for the screenshot: the dialog has faded out and the toast has slid in.
	await expect(page.getByText("Delete your account?")).toBeHidden();
	await expect(toast).toHaveAttribute("data-mounted", "true");
	await expect(toast).toHaveCSS("opacity", "1");
	await evidence(page, spec, "02-demo-toast");

	// Still signed in: the refusal did not end the session.
	await expect(page).toHaveURL(/\/profile$/);
});
