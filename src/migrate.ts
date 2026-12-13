// Versioned on-disk records: `run.json`, `session.json` (run and child), `child.json`, `result.json` (run and
// child), and the messages in inboxes (`inbox/<id>.json`). Every read of these goes through `readVersioned` (or its strict and lenient forms here), which
//
//   1. reads the record's `version` (a file without one is the first version, as Pirex wrote them before records
//      carried one; the record read back says so),
//   2. refuses a record newer than this Pirex (`NewerRecordError`: "this run was written by a newer Pirex"),
//   3. applies each upgrade from that version to the current one, in order,
//   4. validates the result against the current schema (domain.ts), and
//   5. when the caller holds the conversation's writer lock (lock.ts) and passes it, rewrites the file atomically in
//      its upgraded form. Without the lock the upgrade stays in memory: a file another process holds is never
//      rewritten, and read-only commands (`inspect`, `list`) never write.
//
// Writers stamp `version: currentVersion(VERSIONED.x)` on the records they create. A record changed after it was
// read keeps the version it was upgraded to.
//
// To change a record's shape: make the schema in domain.ts describe the new shape, append an upgrade to the record's
// `upgrades` below that turns the previous version into it, and update the writers. The current version is the first
// version plus the number of upgrades, so it moves with the list.
import {
	type AgentMessage,
	type ChildManifest,
	type ChildResult,
	type JsonObject,
	JsonObjectSchema,
	type ParentResult,
	type RecordKind,
	Records,
	type RunManifest,
	type SessionRecord,
} from "./domain.js";
import { readJson, writeJsonAtomic } from "./fsutil.js";
import type { StoreLock } from "./lock.js";
import { compile } from "@earendil-works/pi-schema";

/** Turns a record of one version into the next. It gets a copy it may change; `version` is set afterwards. */
export type Upgrade = (record: JsonObject) => JsonObject;

export type VersionedRecord<T> = {
	readonly kind: RecordKind<T>;
	/** The oldest version this Pirex reads, and the version of a file without a `version` field. */
	readonly first: number;
	/** `upgrades[i]` turns version `first + i` into `first + i + 1`. Tests may push hypothetical upgrades. */
	readonly upgrades: Upgrade[];
};

/**
 * Every versioned record. The first five start at version 2: Pirex's format when `run.json` was the only one to say
 * so. Messages came later, and start at 1.
 */
export const VERSIONED: {
	readonly run: VersionedRecord<RunManifest>;
	readonly session: VersionedRecord<SessionRecord>;
	readonly child: VersionedRecord<ChildManifest>;
	readonly childResult: VersionedRecord<ChildResult>;
	readonly parentResult: VersionedRecord<ParentResult>;
	readonly message: VersionedRecord<AgentMessage>;
} = {
	run: { kind: Records.run, first: 2, upgrades: [] },
	session: { kind: Records.session, first: 2, upgrades: [] },
	child: { kind: Records.child, first: 2, upgrades: [] },
	childResult: { kind: Records.childResult, first: 2, upgrades: [] },
	parentResult: { kind: Records.parentResult, first: 2, upgrades: [] },
	message: { kind: Records.message, first: 1, upgrades: [] },
};

/** The version this Pirex writes. */
export const currentVersion = (record: VersionedRecord<unknown>): number => record.first + record.upgrades.length;

/** A record written by a Pirex newer than this one, which this one must not read or rewrite. */
export class NewerRecordError extends Error {
	readonly file: string;
	readonly version: number;
	readonly supported: number;

	constructor(file: string, kind: string, version: number, supported: number) {
		super(
			`${file}: this run was written by a newer Pirex (${kind} version ${version}; this Pirex reads up to ` +
				`version ${supported}). Upgrade Pirex to open it.`,
		);
		this.name = "NewerRecordError";
		this.file = file;
		this.version = version;
		this.supported = supported;
	}
}

const jsonObject = compile(JsonObjectSchema);

/** `value` as the current version of `record`: upgraded and validated. Says whether it was upgraded. */
export function upgradeRecord<T>(
	record: VersionedRecord<T>,
	value: unknown,
	where: string,
): { value: T; upgraded: boolean } {
	const { kind, first, upgrades } = record;
	if (!jsonObject.check(value)) throw new Error(`${where} is not a valid ${kind.name}: not a JSON object`);
	const current = first + upgrades.length;
	const stated = value["version"];
	const version = stated === undefined ? first : stated;
	if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
		throw new Error(`${where} is not a valid ${kind.name}: /version must be a positive integer`);
	}
	if (version > current) throw new NewerRecordError(where, kind.name, version, current);
	if (version < first) {
		throw new Error(
			`${where} is a ${kind.name} of version ${version}, older than this Pirex reads (${first} to ${current})`,
		);
	}
	let upgraded: JsonObject = { ...value, version };
	for (let from = version; from < current; from++) {
		const upgrade = upgrades[from - first];
		if (!upgrade) throw new Error(`no upgrade for ${kind.name} version ${from}`);
		upgraded = { ...upgrade(structuredClone(upgraded)), version: from + 1 };
	}
	if (!kind.check(upgraded)) {
		const from = version === current ? "" : ` (upgraded from version ${version})`;
		throw new Error(`${where} is not a valid ${kind.name}${from}: ${kind.problems(upgraded)}`);
	}
	return { value: upgraded, upgraded: version !== current };
}

export type ReadVersionedOptions = {
	/**
	 * The writer lock of the conversation the file belongs to (the parent's for the run's files, the child's worker
	 * lock for a child's), held by this process. Only then is an upgraded file rewritten.
	 */
	readonly lock?: StoreLock | undefined;
};

/**
 * The current version of the record of `record`'s kind in `file`, or undefined when the file does not exist. Throws
 * when it is malformed, invalid, or newer than this Pirex.
 */
export function readVersioned<T>(
	record: VersionedRecord<T>,
	file: string,
	{ lock }: ReadVersionedOptions = {},
): T | undefined {
	const raw = readJson(file);
	if (raw === undefined) return undefined;
	const { value, upgraded } = upgradeRecord(record, raw, file);
	if (upgraded && lock) writeJsonAtomic(file, value);
	return value;
}

/** Like `readVersioned`; throws when the file is missing. */
export function requireVersioned<T>(record: VersionedRecord<T>, file: string, options?: ReadVersionedOptions): T {
	const value = readVersioned(record, file, options);
	if (value === undefined) throw new Error(`No ${record.kind.name} at ${file}`);
	return value;
}

/**
 * Like `readVersioned`, for views that skip what they cannot read: undefined also when the file is malformed or
 * invalid. A record from a newer Pirex is still refused (thrown), never mistaken for a missing one.
 */
export function readVersionedLenient<T>(
	record: VersionedRecord<T>,
	file: string,
	options?: ReadVersionedOptions,
): T | undefined {
	try {
		return readVersioned(record, file, options);
	} catch (error) {
		if (error instanceof NewerRecordError) throw error;
		return undefined;
	}
}
