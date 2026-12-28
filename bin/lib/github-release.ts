/**
 * The GitHub release of a version, made by `deploy-production` once the version
 * is out, so that the Releases page does not fall behind the tags.
 *
 * The notes are the version's entry in UPGRADING.md for the starter itself,
 * and GitHub's own summary of the commits for a project. A convenience, not a
 * step of the release: on another host, without `gh`, or when GitHub refuses,
 * it says so and the release stands.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { githubRepo } from "./ci-checks";

/** The body of the `## X.Y.Z` entry in UPGRADING.md, without its heading and closing rule; null when there is none. */
export function upgradingEntry(markdown: string, version: string): string | null {
	const wanted = version.replace(/^v/, "");
	const lines = markdown.split(/\r?\n/);
	const start = lines.findIndex((l) => l.startsWith("## ") && l.slice(3).split(/\s/)[0] === wanted);
	if (start === -1) return null;
	const length = lines.slice(start + 1).findIndex((l) => l.startsWith("## "));
	const body = lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join("\n");
	return body.trim().replace(/\n+---$/, "").trim() || null;
}

const gh = (args: string[], input?: string) => execFileSync("gh", args, { encoding: "utf-8", input, stdio: ["pipe", "pipe", "pipe"] }).trim();

/** Publish the release of an already pushed tag, unless it has one. Never throws. */
export function publishGithubRelease(tag: string, ofTheStarter: boolean): void {
	try {
		const repo = githubRepo(execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf-8" }));
		if (!repo) return;
		try {
			gh(["release", "view", tag, "--repo", repo]);
			return console.log(`✓ GitHub release ${tag} exists`);
		} catch {
			// None yet, or `gh` does not work: creating it tells which.
		}
		const notes = ofTheStarter && existsSync("UPGRADING.md") ? upgradingEntry(readFileSync("UPGRADING.md", "utf-8"), tag) : null;
		const url = gh(["release", "create", tag, "--repo", repo, "--verify-tag", "--title", tag, ...(notes ? ["--notes-file", "-"] : ["--generate-notes"])], notes ?? undefined);
		console.log(`✓ GitHub release: ${url}`);
	} catch (error) {
		const e = error as { stderr?: string; message?: string };
		console.log(`Note: no GitHub release for ${tag} (${(e.stderr || e.message || "").trim().split("\n")[0]}). ${tag} itself is fine; add it with: gh release create ${tag} --generate-notes`);
	}
}
