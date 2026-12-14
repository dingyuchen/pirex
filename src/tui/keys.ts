import type { KeyEvent } from "@opentui/core";

export type Shortcut = Pick<KeyEvent, "name" | "ctrl" | "meta" | "shift" | "sequence">;

const directions = new Map([
	["n", "down"],
	["p", "up"],
	["b", "left"],
	["f", "right"],
]);

export const movementAliases = new Map([...directions].map(([key, direction]) => [direction, "ctrl+" + key]));

/** Normalize Cocoa movement for every pane control. Unhandled keys still reach OpenTUI unchanged. */
export function shortcut(key: Shortcut): Shortcut {
	const name = key.ctrl && !key.meta && !key.shift ? directions.get(key.name) : undefined;
	return name ? { name, ctrl: false, meta: false, shift: false, sequence: "" } : key;
}
