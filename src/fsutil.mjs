// Small filesystem helpers: atomic JSON writes and tolerant reads.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Write `value` as JSON to `file` atomically: a temp file in the same directory, fsync, then rename. */
export function writeJsonAtomic(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const fd = fs.openSync(tmp, "w");
	try {
		fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmp, file);
}

/** Create `file` with `value` only if it does not exist. Returns true when this call created it. */
export function createJsonExclusive(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
	try {
		fs.linkSync(tmp, file); // atomic create-if-absent
		return true;
	} catch (error) {
		if (error.code === "EEXIST") return false;
		throw error;
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

/** Parsed JSON, or undefined when the file does not exist. Throws on malformed JSON. */
export function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
}

/** Append one JSON line (machine-readable event log). */
export function appendJsonl(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

export function readJsonl(file) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line));
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
