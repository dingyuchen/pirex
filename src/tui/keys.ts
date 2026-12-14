import type { KeyEvent } from "@opentui/core";

export type Shortcut = Pick<KeyEvent, "name" | "ctrl" | "meta" | "shift" | "sequence">;

const directions = new Map([
	["k", "up"],
	["j", "down"],
	["linefeed", "down"],
	["b", "left"],
	["f", "right"],
]);

/** Normalize Cocoa movement for every pane control. Unhandled keys still reach OpenTUI unchanged. */
export function shortcut(key: Shortcut): Shortcut {
	const name =
		key.name === "linefeed" ? "down" : key.ctrl && !key.meta && !key.shift ? directions.get(key.name) : undefined;
	return name ? { name, ctrl: false, meta: false, shift: false, sequence: "" } : key;
}
