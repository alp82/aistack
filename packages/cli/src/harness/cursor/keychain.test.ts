import { expect, it, vi } from "vitest";
import electron from "./fixtures/electron-v10-basic.json";
import { sealForMac } from "./fixtures.js";
import {
	decryptCursorToken,
	KEYCHAIN_SERVICE,
	macKeychainReader,
	type SecurityRunner,
} from "./keychain.js";

it("opens a payload real Electron safeStorage wrote, on the shared v10 path", () => {
	expect(decryptCursorToken(electron.stored, "peanuts", 1)).toBe(
		electron.plain,
	);
	expect(decryptCursorToken(electron.stored, "wrong", 1)).toBeNull();
});

it("opens a macOS payload with the Keychain password and 1003 iterations", () => {
	const token = "header.payload.signature";
	expect(
		decryptCursorToken(sealForMac(token, "keychain-pw"), "keychain-pw"),
	).toBe(token);
});

it.each([
	["a wrong key", sealForMac("header.payload.signature", "other")],
	[
		"no v10 tag",
		`cursor-safe-storage:v1:${Buffer.from("v11abcdefghijklmnop").toString("base64")}`,
	],
	[
		"a truncated body",
		sealForMac("header.payload.signature", "keychain-pw").slice(0, -8),
	],
	[
		"an empty body",
		`cursor-safe-storage:v1:${Buffer.from("v10").toString("base64")}`,
	],
	["no prefix", "header.payload.signature"],
])("rejects a corrupt payload: %s", (_, stored) => {
	expect(decryptCursorToken(stored, "keychain-pw")).toBeNull();
});

const runner = (code: number, stdout = "") =>
	vi.fn<SecurityRunner>().mockResolvedValue({ code, stdout });

it("reads the Cursor Safe Storage password once per process, by service", async () => {
	const run = runner(0, "c2VjcmV0LXBhc3N3b3Jk\n");
	const read = macKeychainReader("darwin", run);
	expect(await read()).toEqual({ password: "c2VjcmV0LXBhc3N3b3Jk" });
	expect(await read()).toEqual({ password: "c2VjcmV0LXBhc3N3b3Jk" });
	expect(run).toHaveBeenCalledTimes(1);
	expect(run).toHaveBeenCalledWith([
		"find-generic-password",
		"-w",
		"-s",
		KEYCHAIN_SERVICE,
	]);
	expect(KEYCHAIN_SERVICE).toBe("Cursor Safe Storage");
});

it.each([
	["a denied prompt (errSecUserCanceled)", 128, "denied"],
	["an auth failure (errSecAuthFailed)", 51, "denied"],
	["a timeout or spawn failure", -1, "denied"],
	["an empty answer", 0, "denied"],
	["a missing item (errSecItemNotFound)", 44, "missing"],
] as const)("reports %s", async (_, code, failure) => {
	const run = runner(code);
	const read = macKeychainReader("darwin", run);
	expect(await read()).toEqual({ failure });
	// A denial is not asked again in the same sync.
	await read();
	expect(run).toHaveBeenCalledTimes(1);
});

it.each(["linux", "win32"] as const)(
	"never runs security on %s",
	async (platform) => {
		const run = runner(0, "pw\n");
		expect(await macKeychainReader(platform, run)()).toEqual({
			failure: "unsupported",
		});
		expect(run).not.toHaveBeenCalled();
	},
);
