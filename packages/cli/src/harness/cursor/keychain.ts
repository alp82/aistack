import { execFile } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";

/**
 * Cursor's encrypted sign-in, as its `cursorAuthTokenStorageCodec` writes it
 * once the `cursor_auth_token_encryption_at_rest` gate is on and the OS keychain
 * is trusted: this prefix, then base64 of Electron `safeStorage.encryptString`.
 */
export const ENCRYPTED_PREFIX = "cursor-safe-storage:v1:";

/**
 * The macOS Keychain item Electron's OSCrypt keeps the safeStorage password in.
 * Electron names it `<app name> Safe Storage` (electron_browser_main_parts.cc),
 * and Cursor's app name is `Cursor`. The account is `Cursor` on current
 * Electron and was `Cursor Key` on older builds, so the lookup matches the
 * service alone.
 */
export const KEYCHAIN_SERVICE = "Cursor Safe Storage";

export type KeychainRead =
	| { password: string }
	| { failure: "unsupported" | "missing" | "denied" };
export type KeychainReader = () => Promise<KeychainRead>;
export type SecurityRunner = (
	args: string[],
) => Promise<{ code: number; stdout: string }>;

const runSecurity: SecurityRunner = (args) =>
	new Promise((resolve) => {
		// The Keychain dialog waits for the user, so the timeout is generous.
		execFile(
			"/usr/bin/security",
			args,
			{ timeout: 120_000, encoding: "utf8" },
			(error, stdout) => {
				const code = (error as { code?: unknown } | null)?.code;
				resolve({
					code: error ? (typeof code === "number" ? code : -1) : 0,
					stdout: error ? "" : stdout,
				});
			},
		);
	});

/**
 * Read the safeStorage password from the macOS Keychain. This can show the
 * system prompt, so only an interactive sync may call it. Nothing is written
 * anywhere: the password lives in memory for this process only.
 *
 * `security` exits with the low byte of the OSStatus: 44 is
 * errSecItemNotFound (-25300). Every other failure, a denied prompt
 * included, reads as denied.
 */
export function macKeychainReader(
	platform: NodeJS.Platform = process.platform,
	run: SecurityRunner = runSecurity,
): KeychainReader {
	let held: Promise<KeychainRead> | undefined;
	return () => {
		held ??= (async (): Promise<KeychainRead> => {
			if (platform !== "darwin") return { failure: "unsupported" };
			const { code, stdout } = await run([
				"find-generic-password",
				"-w",
				"-s",
				KEYCHAIN_SERVICE,
			]);
			if (code === 44) return { failure: "missing" };
			const password = stdout.replace(/\r?\n$/, "");
			if (code !== 0 || !password) return { failure: "denied" };
			return { password };
		})();
		return held;
	};
}

/** The process-wide reader: one Keychain prompt per sync at most. */
export const cursorKeychain = macKeychainReader();

// Chromium's macOS OSCrypt (components/os_crypt/async: keychain_key_provider.mm
// and common/encryptor.cc): key tag `v10`, PBKDF2-HMAC-SHA1 over the Keychain
// password with salt "saltysalt" and 1003 iterations into a 16-byte key,
// AES-128-CBC with PKCS#7 padding and an IV of 16 spaces.
const KEY_TAG = "v10";
const SALT = "saltysalt";
const MAC_ITERATIONS = 1003;
const IV = Buffer.alloc(16, " ");

/**
 * Decrypt Cursor's stored sign-in, or null when the payload is not one this
 * format describes or the key does not open it. `iterations` exists for the
 * Linux `v10` cross-check (1 iteration); macOS always uses 1003.
 */
export function decryptCursorToken(
	stored: string,
	password: string,
	iterations = MAC_ITERATIONS,
): string | null {
	if (!stored.startsWith(ENCRYPTED_PREFIX)) return null;
	const sealed = Buffer.from(stored.slice(ENCRYPTED_PREFIX.length), "base64");
	if (sealed.subarray(0, 3).toString("latin1") !== KEY_TAG) return null;
	const body = sealed.subarray(3);
	if (body.length === 0 || body.length % 16 !== 0) return null;
	try {
		const key = pbkdf2Sync(password, SALT, iterations, 16, "sha1");
		const decipher = createDecipheriv("aes-128-cbc", key, IV);
		return Buffer.concat([decipher.update(body), decipher.final()]).toString(
			"utf8",
		);
	} catch {
		// A wrong key almost always fails the padding check. Never log the value.
		return null;
	}
}
