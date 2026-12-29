// Put `pirex` on PATH for a source checkout on Windows, where the launcher `bun link` makes cannot run the first line of
// bin/pirex.ts. Run it again after moving the checkout or Bun.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findExecutable } from "@/fsutil.ts";
import { windowsLauncher } from "@/windows.ts";

if (process.platform !== "win32") {
	console.error("link:windows is for Windows; run `bun link` here");
	process.exit(2);
}
const bin =
	process.env["BUN_INSTALL_BIN"] || path.join(process.env["BUN_INSTALL"] || path.join(os.homedir(), ".bun"), "bin");
// `bun run` puts a temporary copy of Bun first on PATH, and this script runs on that one.
const temporary = (dir: string) => path.basename(dir).startsWith("bun-node-");
const lasting = (process.env["PATH"] ?? "").split(path.delimiter).filter(dir => !temporary(dir));
const bun = temporary(path.dirname(process.execPath))
	? Bun.which("bun", { PATH: lasting.join(path.delimiter) })
	: process.execPath;
if (!bun) {
	console.error("Bun is not on PATH");
	process.exit(1);
}
const script = path.resolve(import.meta.dir, "..", "bin", "pirex.ts");
const launcher = path.join(bin, "pirex.cmd");
fs.mkdirSync(bin, { recursive: true });
// `bun link` leaves pirex.exe with its pirex.bunx, and an .exe is found before a .cmd.
if (fs.existsSync(path.join(bin, "pirex.bunx")))
	for (const name of ["pirex.exe", "pirex.bunx"]) fs.rmSync(path.join(bin, name), { force: true });
fs.writeFileSync(launcher, windowsLauncher(bun, script));
console.log(`wrote ${launcher}`);
const found = findExecutable("pirex");
if (found?.toLowerCase() !== launcher.toLowerCase())
	console.log(found ? `but \`pirex\` is ${found}, which comes first on PATH` : `add ${bin} to PATH to run \`pirex\``);
