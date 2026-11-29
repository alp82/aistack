import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CURSOR_HOMES_KEY, cursorRootFor } from "../harness/cursor/roots.js";
import {
	forgetHome,
	rememberedHomes,
	rememberHome,
} from "../harness/shared/homes.js";

type Output = { print: (line: string) => void };
const console_: Output = { print: (line) => process.stdout.write(`${line}\n`) };

/**
 * `aistack cursor-folders [list|add|remove] [dir]`: the extra Cursor data
 * folders sync reads, one per `cursor --user-data-dir` instance. The list
 * lives in `~/.config/aistack/harness-homes.json` on this machine, beside the
 * folders sync remembered on its own, and never leaves it.
 */
export async function cursorFoldersCommand(
	action = "list",
	dir: string | undefined,
	out: Output = console_,
): Promise<void> {
	const fail = (line: string) => {
		out.print(line);
		process.exitCode = 1;
	};
	try {
		if (action === "list") {
			const list = await rememberedHomes(CURSOR_HOMES_KEY);
			if (!list.length) {
				out.print(
					"No extra Cursor folders. Sync reads the default folder. Add one with: aistack cursor-folders add <dir>",
				);
				return;
			}
			out.print("Extra Cursor folders sync reads:");
			for (const entry of list) out.print(`  ${entry}`);
			return;
		}
		if (action !== "add" && action !== "remove") {
			fail(`Unknown action "${action}". Use list, add or remove.`);
			return;
		}
		if (!dir) {
			fail(`Name a folder: aistack cursor-folders ${action} <dir>`);
			return;
		}
		const root = await cursorRootFor(dir);
		if (action === "remove") {
			const stored = await rememberedHomes(CURSOR_HOMES_KEY);
			const target =
				[root, await realpath(root).catch(() => root)].find((entry) =>
					stored.includes(entry),
				) ?? root;
			if (await forgetHome(CURSOR_HOMES_KEY, target))
				out.print(`Removed ${target}`);
			else fail(`${root} is not in the list.`);
			return;
		}
		let real: string;
		try {
			real = await realpath(root);
			if (
				path.basename(real) !== "workspaceStorage" ||
				!(await stat(real)).isDirectory()
			)
				throw new Error("not a Cursor folder");
		} catch {
			fail(
				`${dir} holds no Cursor data. Pass the folder you start Cursor with (cursor --user-data-dir <dir>).`,
			);
			return;
		}
		if (await rememberHome(CURSOR_HOMES_KEY, real)) out.print(`Added ${real}`);
		else out.print(`Already in the list: ${real}`);
	} catch (error) {
		fail(
			`Could not update the Cursor folder list: ${(error as Error).message}`,
		);
	}
}
