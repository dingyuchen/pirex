import { shortcut, type Shortcut } from "./keys.js";

export type Stroke = { original: string; alias?: string };

export function keyName(key: Shortcut): string {
	return `${key.ctrl ? "C-" : ""}${key.meta ? "M-" : ""}${key.shift ? "S-" : ""}${key.name}`;
}

export function stroke(key: Shortcut): Stroke {
	const original = keyName(key);
	const alias = keyName(shortcut(key));
	return original === alias ? { original } : { original, alias };
}

// Reconstruct movement aliases for physical keys stored in a path or chosen from help.
function namedStroke(original: string): Stroke {
	const [, ctrl, meta, shift, name] = /^(C-)?(M-)?(S-)?(.*)$/s.exec(original)!;
	return stroke({ name: name!, ctrl: !!ctrl, meta: !!meta, shift: !!shift, sequence: "" });
}

export type Keymap<C, Id extends string = string> = readonly Binding<C, Id>[];

export type Binding<C, Id extends string = string> = {
	key: string;
	label: string;
	alias?: boolean;
	when?: (context: C) => boolean;
	/** Higher values win within a layer. Equal priorities must have disjoint guards. */
	priority?: number;
} & ({ command: Id } | { prefix: Keymap<C, Id> });

export type Match<Id extends string = string> = { key: string; label: string } & (
	| { kind: "command"; command: Id }
	| { kind: "prefix" }
);

export type PrefixState = { owner: string; path: readonly string[] };

export type Step<Id extends string = string> =
	| { kind: "command"; command: Id }
	| { kind: "prefix"; state: PrefixState }
	| { kind: "cancel" | "unbound" }
	| { kind: "invalid"; path: readonly string[] };

function bindingFor<C, Id extends string>(context: C, map: Keymap<C, Id>, key: Stroke) {
	let best: Binding<C, Id> | undefined;
	let ambiguous = false;
	for (const binding of map) {
		if (binding.key !== key.original && !(binding.alias && binding.key === key.alias)) continue;
		if (binding.when && !binding.when(context)) continue;
		if (!best || (binding.priority ?? 0) > (best.priority ?? 0)) {
			best = binding;
			ambiguous = false;
		} else if ((binding.priority ?? 0) === (best.priority ?? 0)) {
			ambiguous = true;
		}
	}
	if (ambiguous) throw new Error(`Ambiguous key binding for ${key.original}`);
	return best;
}

function cancels(key: string): boolean {
	return key === "escape" || key === "C-g";
}

/** Layers are ordered highest first. Only dispatch owns side effects, timers and the current state. */
export function createKeymap<C, Id extends string = string>(activeMaps: (context: C) => readonly Keymap<C, Id>[]) {
	function lookup(context: C, maps: readonly Keymap<C, Id>[], key: Stroke) {
		const prefixes: Keymap<C, Id>[] = [];
		let match: Match<Id> | undefined;
		for (const map of maps) {
			const binding = bindingFor(context, map, key);
			if (!binding) continue;
			if ("command" in binding) {
				if (match) continue;
				match = { key: key.original, label: binding.label, kind: "command", command: binding.command };
				break;
			}
			match ??= { key: key.original, label: binding.label, kind: "prefix" };
			prefixes.push(binding.prefix);
		}
		return { match, prefixes };
	}

	function mapsAt(context: C, path: readonly string[]) {
		let maps = activeMaps(context);
		for (const [index, key] of path.entries()) {
			if (index > 0 && cancels(key)) return [];
			maps = lookup(context, maps, namedStroke(key)).prefixes;
			if (!maps.length) break;
		}
		return maps;
	}

	function resolve(context: C, path: readonly string[], key: Stroke | string): Match<Id> | undefined {
		const input = typeof key === "string" ? namedStroke(key) : key;
		if (path.length && cancels(input.original)) return undefined;
		return lookup(context, mapsAt(context, path), input).match;
	}

	function continuations(context: C, path: readonly string[]): Match<Id>[] {
		const maps = mapsAt(context, path);
		const keys = new Set(maps.flatMap(map => map.map(binding => binding.key)));
		const matches: Match<Id>[] = [];
		for (const key of keys) {
			if (path.length && cancels(key)) continue;
			const { match } = lookup(context, maps, namedStroke(key));
			if (match) matches.push(match);
		}
		return matches;
	}

	function step(context: C, state: PrefixState | undefined, owner: string, key: Stroke | string): Step<Id> {
		const path = state?.owner === owner ? state.path : [];
		const original = typeof key === "string" ? key : key.original;
		if (path.length && cancels(original)) return { kind: "cancel" };
		const match = resolve(context, path, key);
		if (!match) return path.length ? { kind: "invalid", path: [...path, original] } : { kind: "unbound" };
		if (match.kind === "command") return { kind: "command", command: match.command };
		return { kind: "prefix", state: { owner, path: [...path, original] } };
	}

	return { resolve, continuations, step };
}
