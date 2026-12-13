// Classifying why an agent's work failed, from what its runtime reports: Codex's `codexErrorInfo` and HTTP status,
// Claude Code's assistant `error` code and `api_error_status`, an ACP agent's JSON-RPC error code and data, and, when
// nothing structured is there, the message itself. The kind tells the parent what to do next: wait for the usage
// reset (Pirex does that itself; see conversation.ts), sign in again, try again, or use another agent.
import { exhaustedReset, type Limit } from "./limits.js";
import type { Failure, FailureKind } from "./types.js";

/** What a runtime knows about a failure. Every field but `message` is optional. */
export type FailureSignals = {
	readonly message: string;
	/** The HTTP status of the provider's response. */
	readonly status?: number | undefined;
	/** The runtime's own error code (`usageLimitExceeded`, `rate_limit`, `authentication_failed`, ...). */
	readonly code?: string | undefined;
	/** When the limit resets, if the error said: Unix seconds or milliseconds, or an ISO 8601 date. */
	readonly resetsAt?: number | string | undefined;
	/** The account usage the runtime last reported; used for the reset time when the error lacks one. */
	readonly limits?: readonly Limit[] | undefined;
};

const CODES: Record<FailureKind, readonly string[]> = {
	usage_limit: [
		"usagelimitexceeded",
		"usage_limit_reached",
		"usage_limit",
		"rate_limit",
		"rate_limit_error",
		"rate_limit_exceeded",
		"quota_exceeded",
		"resource_exhausted",
	],
	auth: [
		"unauthorized",
		"authentication_failed",
		"authentication_error",
		"auth_required",
		"permission_error",
		"invalid_api_key",
		"oauth_org_not_allowed",
		"account_on_hold",
		"verification_required",
		"cloud_credential_error",
		"not_logged_in",
	],
	transient: [
		"serveroverloaded",
		"internalservererror",
		"responsestreamdisconnected",
		"responsestreamconnectionfailed",
		"httpconnectionfailed",
		"overloaded",
		"overloaded_error",
		"server_error",
		"api_error",
		"service_unavailable",
		"timeout",
	],
	other: [],
};

const TEXT: readonly (readonly [FailureKind, RegExp])[] = [
	[
		"usage_limit",
		/usage limit|rate.?limit|quota|too many requests|hit your (?:session |weekly )?limit|limit reached|\b429\b/i,
	],
	[
		"auth",
		/unauthori[sz]ed|authenticat|invalid (?:x-)?api.?key|not (?:signed|logged) in|log ?in again|sign ?in again|credentials? (?:expired|invalid)|\b401\b|\b403\b/i,
	],
	[
		"transient",
		/overloaded|temporar(?:y|ily)|unavailable|timed? ?out|econnreset|econnrefused|epipe|etimedout|enotfound|eai_again|socket hang up|network|connection (?:reset|refused|closed|error|failed)|stream disconnected|\b5\d\d\b/i,
	],
];

function statusKind(status: number): FailureKind | undefined {
	if (status === 429) return "usage_limit";
	if (status === 401 || status === 403) return "auth";
	if (status === 408 || status === 425 || status >= 500) return "transient";
	return undefined;
}

/** A reset time as an ISO date, from Unix seconds or milliseconds or a date string; undefined when it is not one. */
export function resetDate(value: number | string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const ms = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
	const date = new Date(ms);
	return ms > 0 && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Classify a failure. A `usage_limit` failure carries `resetsAt` when the error, its text, or the limits tell. */
export function classifyFailure(signals: FailureSignals, now = Date.now()): Failure {
	const message = signals.message.trim() || "the agent failed";
	const code = signals.code?.toLowerCase();
	const byCode = code ? (Object.keys(CODES) as FailureKind[]).find(kind => CODES[kind].includes(code)) : undefined;
	const byStatus = signals.status ? statusKind(signals.status) : undefined;
	// A connection failure's code says little; the status it carries says more.
	const kind =
		(byCode === "transient" && byStatus ? byStatus : byCode) ??
		byStatus ??
		TEXT.find(([, pattern]) => pattern.test(message))?.[0] ??
		"other";
	if (kind !== "usage_limit") return { kind, message };
	// Claude Code's older usage-limit text ends with the reset time: `...usage limit reached|1767225600`.
	const inText = /\|(\d{10,13})\b/.exec(message)?.[1];
	const resetsAt =
		resetDate(signals.resetsAt) ??
		resetDate(inText === undefined ? undefined : Number(inText)) ??
		resetDate(exhaustedReset(signals.limits ?? [], now));
	return { kind, message, ...(resetsAt ? { resetsAt } : {}) };
}
