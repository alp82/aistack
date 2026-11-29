import { describe, expect, it } from "vitest";
import { b, msg, ts, u } from "./fixtures.js";
import {
	decodeMessage,
	firstMessage,
	firstString,
	firstUint,
	timestampMs,
	WireError,
} from "./wire.js";

describe("decodeMessage", () => {
	it("reads varints, strings and nested messages by field number", () => {
		const fields = decodeMessage(
			msg(u(1, 1532), u(2, 300), b(7, "bot-1"), b(9, msg(u(1, 5)))),
		);
		expect(firstUint(fields, 1)).toBe(1532);
		expect(firstUint(fields, 2)).toBe(300);
		expect(firstString(fields, 7)).toBe("bot-1");
		const nested = firstMessage(fields, 9);
		expect(nested && firstUint(nested, 1)).toBe(5);
	});

	it("keeps every occurrence of a repeated field in order", () => {
		const fields = decodeMessage(msg(b(20, "a"), b(20, "b")));
		expect(fields.get(20)?.length).toBe(2);
		expect(firstString(fields, 20)).toBe("a");
	});

	it("reads a varint wider than 32 bits", () => {
		expect(firstUint(decodeMessage(u(1, 1_795_386_204_000)), 1)).toBe(
			1_795_386_204_000,
		);
	});

	it("skips fixed64 and fixed32 fields", () => {
		const fixed64 = Uint8Array.from([0x09, 1, 2, 3, 4, 5, 6, 7, 8]);
		const fixed32 = Uint8Array.from([0x15, 1, 2, 3, 4]);
		const fields = decodeMessage(msg(fixed64, fixed32, u(3, 7)));
		expect(firstUint(fields, 3)).toBe(7);
	});

	it("throws a WireError on a truncated buffer", () => {
		const truncated = b(1, "abcdef").slice(0, 4);
		expect(() => decodeMessage(truncated)).toThrow(WireError);
	});

	it("throws a WireError on a deprecated group wire type", () => {
		expect(() => decodeMessage(Uint8Array.from([0x0b]))).toThrow(WireError);
	});

	it("returns null for a missing field or the wrong wire type", () => {
		const fields = decodeMessage(msg(u(1, 3), b(2, "x")));
		expect(firstUint(fields, 9)).toBeNull();
		expect(firstString(fields, 1)).toBeNull();
		expect(firstUint(fields, 2)).toBeNull();
	});
});

describe("timestampMs", () => {
	it("converts a google.protobuf.Timestamp to epoch ms", () => {
		const at = Date.UTC(2026, 10, 22, 23, 23, 24, 160);
		expect(timestampMs(ts(at))).toBe(at);
	});

	it("returns null without seconds", () => {
		expect(timestampMs(msg(u(2, 5)))).toBeNull();
	});
});
