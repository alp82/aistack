import { createCipheriv, pbkdf2Sync } from "node:crypto";
import type { LocalSessionData } from "./evidence.js";
export const AT = Date.UTC(2026, 8, 10, 12);
export const session = (
	overrides: Partial<LocalSessionData> = {},
): LocalSessionData => ({
	id: "local-session",
	canonicalWorkspacePath: "/synthetic/project",
	timestamp: new Date(AT).toISOString(),
	createdAtSource: "composer-metadata",
	resolutionState: "complete",
	messages: [
		{
			id: "user",
			role: "user",
			contentLength: 8,
			timestamp: new Date(AT).toISOString(),
			timestampSource: "composer-created-at",
		},
		{
			id: "reply",
			role: "assistant",
			contentLength: 8,
			model: "claude-sonnet-4-6",
			timestamp: new Date(AT + 1000).toISOString(),
			timestampSource: "composer-timing",
		},
	],
	...overrides,
});

/** Seal a token the way Cursor does on macOS: Chromium OSCrypt `v10`, 1003 iterations. */
export function sealForMac(token: string, password: string): string {
	const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
	const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
	const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
	return `cursor-safe-storage:v1:${Buffer.concat([Buffer.from("v10"), body]).toString("base64")}`;
}
