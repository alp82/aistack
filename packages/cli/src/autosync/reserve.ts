// The machine-wide attempt reservation for `sync --auto`.
//
// Every account folder of every harness carries a hook, so two sessions started
// at the same moment from two accounts start two background syncs at once. The
// reservation file lives in ~/.config/aistack, one per machine and not one per
// account, and this function lets exactly one of those processes run.
//
// Two races the old open-then-write version lost, both found by running eight
// processes against one stale reservation (all eight ran):
//
//   1. A file created with `wx` is empty until its writer fills it, and an empty
//      file read as timestamp 0, so a second process took the reservation over.
//   2. Two processes that both found a stale reservation both deleted it, and
//      the second delete removed the first process's fresh reservation.
//
// The check and the write now happen under a short mutex, a directory created
// with `mkdir` (atomic on every file system). The reservation itself is written
// to a private file and renamed into place, so it never exists half written.

import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/** How long a process waits for the mutex before it stands down. */
const MUTEX_WAIT_MS = 2_000;
/** A mutex older than this was left by a crashed process and is cleared. */
const MUTEX_STALE_MS = 30_000;

const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

function sleep(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquire(mutex: string): boolean {
	const deadline = Date.now() + MUTEX_WAIT_MS;
	for (;;) {
		try {
			mkdirSync(mutex);
			return true;
		} catch (error) {
			if (code(error) !== "EEXIST") throw error;
		}
		try {
			if (Date.now() - statSync(mutex).mtimeMs >= MUTEX_STALE_MS)
				rmSync(mutex, { recursive: true, force: true });
		} catch (error) {
			if (code(error) !== "ENOENT") throw error;
		}
		if (Date.now() >= deadline) return false;
		sleep(5 + Math.random() * 10);
	}
}

/**
 * Is the reservation in `file` still inside its window? A file without a
 * timestamp (an older CLI that crashed between create and write) is judged by
 * its modification time, so it is held for one window and never forever.
 */
function isHeld(file: string, now: number, windowMs: number): boolean {
	let content: string;
	try {
		content = readFileSync(file, "utf-8").trim();
	} catch (error) {
		if (code(error) === "ENOENT") return false;
		throw error;
	}
	const held = content === "" ? Number.NaN : Number(content);
	if (Number.isFinite(held)) return now - held < windowMs;
	return Date.now() - statSync(file).mtimeMs < windowMs;
}

/** True when this process may run the attempt; false when another one holds it. */
export function reserveAttempt(
	file: string,
	now: number,
	windowMs: number,
): boolean {
	mkdirSync(dirname(file), { recursive: true });
	const mutex = `${file}.lock`;
	if (!acquire(mutex)) return false;
	try {
		if (isHeld(file, now, windowMs)) return false;
		const own = `${file}.${process.pid}.${randomUUID()}`;
		writeFileSync(own, String(now));
		renameSync(own, file);
		return true;
	} finally {
		rmSync(mutex, { recursive: true, force: true });
	}
}
