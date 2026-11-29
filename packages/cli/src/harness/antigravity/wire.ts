// Protobuf wire-format reader for Antigravity's stores. No schema, no
// dependency: Antigravity publishes no format, so field numbers come from the
// descriptors embedded in the `agy` binary (antigravity-cli 1.5.17), which
// name every field this adapter reads:
//
//   exa.cortex_pb.CortexStepMetadata   1 created_at, 4 tool_call,
//                                      7 finished_generating_at, 9 model_usage,
//                                      20 source_trajectory_step_info
//   exa.codeium_common_pb.ModelUsageStats
//                                      1 model, 2 input_tokens, 3 output_tokens,
//                                      4 cache_write_tokens, 5 cache_read_tokens,
//                                      6 api_provider, 9 thinking_output_tokens
//   exa.cortex_pb.SourceTrajectoryStepInfo
//                                      3 metadata_index
//   exa.codeium_common_pb.ChatToolCall 2 name, 3 arguments_json
//   exa.cortex_pb.ChatModelMetadata    3 model, 19 response_model
//   exa.cortex_pb.CortexTrajectoryMetadata
//                                      1 workspaces, 5 parent_conversation_id,
//                                      7 workspace_uris
//   exa.cortex_pb.CortexWorkspaceMetadata
//                                      1 workspace_folder_absolute_uri
//
// A malformed buffer throws `WireError`; callers count it, never print it.

export class WireError extends Error {
	readonly code = "wire-malformed";
}

export type WireValue = number | Uint8Array;
export type Fields = Map<number, WireValue[]>;

function readVarint(buf: Uint8Array, at: number): [number, number] {
	let value = 0;
	let scale = 1;
	for (let i = 0; i < 10; i++) {
		if (at + i >= buf.length) throw new WireError("truncated varint");
		const byte = buf[at + i] as number;
		// Numbers stay exact up to 2^53, far past any token count, enum or
		// epoch second. A larger uint64 (Antigravity writes -1 sentinels) only
		// loses precision in a field nobody reads.
		value += (byte & 0x7f) * scale;
		scale *= 0x80;
		if (byte < 0x80) return [value, at + i + 1];
	}
	throw new WireError("varint too long");
}

/** Every field of one message, by number, in wire order. */
export function decodeMessage(buf: Uint8Array): Fields {
	const fields: Fields = new Map();
	let at = 0;
	while (at < buf.length) {
		const [key, next] = readVarint(buf, at);
		at = next;
		const field = Math.floor(key / 8);
		const wireType = key % 8;
		if (field === 0) throw new WireError("field number 0");
		let value: WireValue | null = null;
		if (wireType === 0) {
			[value, at] = readVarint(buf, at);
		} else if (wireType === 2) {
			const [length, start] = readVarint(buf, at);
			if (start + length > buf.length) throw new WireError("truncated bytes");
			value = buf.subarray(start, start + length);
			at = start + length;
		} else if (wireType === 1 || wireType === 5) {
			const width = wireType === 1 ? 8 : 4;
			if (at + width > buf.length) throw new WireError("truncated fixed");
			at += width;
		} else {
			throw new WireError(`unsupported wire type ${wireType}`);
		}
		if (value === null) continue;
		const list = fields.get(field);
		if (list) list.push(value);
		else fields.set(field, [value]);
	}
	return fields;
}

/** The first varint in `field`, or null. */
export function firstUint(fields: Fields, field: number): number | null {
	const value = fields.get(field)?.find((v) => typeof v === "number");
	return typeof value === "number" ? value : null;
}

/** The first length-delimited value in `field`, or null. */
export function firstBytes(fields: Fields, field: number): Uint8Array | null {
	const value = fields.get(field)?.find((v) => v instanceof Uint8Array);
	return value instanceof Uint8Array ? value : null;
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

/** The first length-delimited value in `field` as UTF-8, or null when absent or empty. */
export function firstString(fields: Fields, field: number): string | null {
	const bytes = firstBytes(fields, field);
	if (!bytes || bytes.length === 0) return null;
	return utf8.decode(bytes);
}

/** The first nested message in `field`, decoded, or null. */
export function firstMessage(fields: Fields, field: number): Fields | null {
	const bytes = firstBytes(fields, field);
	return bytes ? decodeMessage(bytes) : null;
}

/** A `google.protobuf.Timestamp` as epoch ms, or null without seconds. */
export function timestampMs(buf: Uint8Array | Fields | null): number | null {
	if (buf === null) return null;
	const fields = buf instanceof Map ? buf : decodeMessage(buf);
	const seconds = firstUint(fields, 1);
	if (seconds === null || seconds === 0) return null;
	const nanos = firstUint(fields, 2) ?? 0;
	return seconds * 1000 + Math.floor(nanos / 1_000_000);
}
