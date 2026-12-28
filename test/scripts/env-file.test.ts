import { describe, expect, it } from "vitest";
import { askWithDeployKey } from "../../bin/lib/deploy-key";
import { fillEnv } from "../../bin/lib/setup-ci";
import { CliKeyError } from "../../src/cli/utils/db";
import { parseEnv } from "../../src/cli/utils/env-file";

describe("parseEnv", () => {
	it("takes a value appended below the template's empty line", () => {
		expect(parseEnv("CLI_API_KEY=\nOTHER=1\nCLI_API_KEY=mine\n").CLI_API_KEY).toBe("mine");
	});

	it("accepts export, spaces, quotes, comments, CRLF and a BOM", () => {
		expect(parseEnv(`\uFEFFA=1\r\nexport B=2\r\nC = 3\r\nD="x # y" # note\r\nE='q'\r\nF=v # note\r\nG=a#b\r\nH= # none\r\n# I=no\r\nJ="a\\"b"\r\n`)).toEqual({
			A: "1", B: "2", C: "3", D: "x # y", E: "q", F: "v", G: "a#b", H: "", J: 'a"b',
		});
	});

	it("is what fillEnv goes by", () => {
		const file = "KEY=\nKEY = mine\n";
		expect(fillEnv(file, { KEY: "new" })).toEqual({ content: file, changed: [] });
		expect(fillEnv(file, { KEY: "new" }, { overwrite: true }).content).toBe("KEY=\nKEY=new\n");
	});
});

describe("askWithDeployKey", () => {
	it("retries while the key is refused, and gives up with null", async () => {
		let calls = 0;
		const later = async () => {
			if (++calls < 3) throw new CliKeyError("not yet");
			return "ok";
		};
		expect(await askWithDeployKey(later, { delayMs: 0 })).toBe("ok");
		expect(await askWithDeployKey(() => Promise.reject(new CliKeyError("old code")), { attempts: 2, delayMs: 0 })).toBeNull();
	});

	it("does not hide any other failure", async () => {
		await expect(askWithDeployKey(() => Promise.reject(new Error("HTTP 503")), { delayMs: 0 })).rejects.toThrow("HTTP 503");
	});
});
