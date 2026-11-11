import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type APIRequestContext, type Page } from "@playwright/test";

/** The CLI API key the dev server was started with: how a test acts as an operator. */
export const cliKey = readFileSync(".env.local", "utf-8").match(/^CLI_API_KEY=["']?([^"'\s]+)/m)?.[1];
export const cli = { headers: { "x-api-key": cliKey ?? "" } };

/** A screenshot under e2e/evidence/<spec>/ (gitignored: the starter keeps no evidence in the repo). */
export const evidence = (page: Page, spec: string, step: string) => page.screenshot({ path: `e2e/evidence/${spec}/${step}.png` });

/**
 * A throwaway user, made through the CLI API (allowed even in demo mode) and signed in
 * through the real form. The password is made here and never stored.
 */
export async function signedInUser(request: APIRequestContext, page: Page) {
	const email = `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
	const password = `E2e-${randomUUID()}`;
	const created = await request.post("/api/cli/users", { ...cli, data: { email, password, role: "user" } });
	expect(created.ok()).toBe(true);

	await page.goto("/");
	await page.getByLabel("Email").fill(email);
	await page.getByLabel("Password", { exact: true }).fill(password);
	await page.getByRole("button", { name: "Sign In" }).click();
	await expect(page.getByText("Welcome to Your App")).toBeVisible();
	return email;
}
