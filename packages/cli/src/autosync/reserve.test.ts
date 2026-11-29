import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { reserveAttempt } from "./reserve.js";

/**
 * Hooks fire from every account folder, so two sessions started at the same
 * moment from two accounts run two `sync --auto` processes at once. The
 * reservation file is per machine, not per account, and exactly one of them
 * may run.
 */

const HOUR = 3_600_000;
let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "aistack-reserve-"));
	file = join(dir, "attempt");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("reserveAttempt", () => {
	test("the first caller reserves and a second inside the window does not", () => {
		const now = Date.now();
		expect(reserveAttempt(file, now, 6 * HOUR)).toBe(true);
		expect(reserveAttempt(file, now + 1, 6 * HOUR)).toBe(false);
	});

	test("a reservation past its window is taken over", () => {
		const now = Date.now();
		writeFileSync(file, String(now - 7 * HOUR));
		expect(reserveAttempt(file, now, 6 * HOUR)).toBe(true);
	});

	test("a reservation another process has created but not yet filled is held", () => {
		// The window between creating the file and writing the timestamp used to
		// read as timestamp 0, which let a second process take the attempt over.
		writeFileSync(file, "");
		expect(reserveAttempt(file, Date.now(), 6 * HOUR)).toBe(false);
	});

	test("leaves no temporary files behind", () => {
		reserveAttempt(file, Date.now(), 6 * HOUR);
		reserveAttempt(file, Date.now(), 6 * HOUR);
		expect(readdirSync(dir)).toEqual(["attempt"]);
	});

	test("processes racing for a stale reservation reserve it exactly once", async () => {
		const module = fileURLToPath(new URL("./reserve.ts", import.meta.url));
		for (let round = 0; round < 4; round++) {
			const now = Date.now();
			writeFileSync(file, String(now - 7 * HOUR));
			const start = now + 400;
			const script = `
				const { reserveAttempt } = await import(${JSON.stringify(module)});
				while (Date.now() < ${start}) {}
				process.stdout.write(String(reserveAttempt(${JSON.stringify(file)}, ${now}, ${6 * HOUR})));
			`;
			const results = await Promise.all(
				Array.from(
					{ length: 8 },
					() =>
						new Promise<string>((resolve, reject) => {
							const child = spawn(
								process.execPath,
								[
									"--experimental-strip-types",
									"--input-type=module",
									"-e",
									script,
								],
								{ stdio: ["ignore", "pipe", "inherit"] },
							);
							let out = "";
							child.stdout.on("data", (chunk) => {
								out += chunk;
							});
							child.on("error", reject);
							child.on("close", () => resolve(out.trim()));
						}),
				),
			);
			expect(results.filter((r) => r === "true")).toHaveLength(1);
			expect(results.filter((r) => r === "false")).toHaveLength(7);
			expect(existsSync(file)).toBe(true);
		}
	}, 30_000);
});
