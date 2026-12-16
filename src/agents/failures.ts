// Classifying why an agent's work failed, from what its runtime reports: Codex's `codexErrorInfo` and HTTP status,
// Claude Code's assistant `error` code and `api_error_status`, an ACP agent's JSON-RPC error code and data, and, when
// nothing structured is there, the message itself. The kind tells the parent what to do next: wait for the usage
// reset (Pirex does that itself; see conversation.ts), sign in again, try again, or use another agent.
import { attempt, Result } from "../effect.ts";
import { exhaustedReset, type Limit } from "./limits.ts";
import type { Failure, FailureKind } from "./types.ts";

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

// Each accepted unit starts with a distinct letter, including all abbreviations.
const DURATION_UNITS_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const DURATION_PART = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-zA-Z])/gi;
const RELATIVE_CUE = new RegExp(
	String.raw`\b(?:try again|retry|resets?|available)\s+(?:in|after)\s+((?:${DURATION_PART.source}(?:\s*(?:,|and)?\s*)?)+)`,
	"gi",
);

const ISO_CUE =
	/\b(?:(?:try again|retry|available)\s+(?:at|on|after)|resets?(?:\s+(?:at|on))?)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))(?![\d:a-zA-Z])/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_PATTERN =
	"Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";

const CLOCK_CUE = new RegExp(
	`\\b(?:(?:try again|retry|available)\\s+(?:at|on|after)|resets?(?:\\s+(?:at|on))?)\\s+` +
		`(?:(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?:,?\\s+|,\\s*)(?:at\\s+)?)?` +
		`(?:(\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?:\\s*(a\\.?m\\.?|p\\.?m\\.?))?|(\\d{1,2})\\s*(a\\.?m\\.?|p\\.?m\\.?))(?![\\d:a-zA-Z])` +
		`(?:\\s*(?:\\(([^)]+)\\)|((?:UTC|GMT)(?:[+-]\\d{1,2}(?::?\\d{2})?)?|[A-Za-z]+\\/[A-Za-z0-9_+-]+(?:\\/[A-Za-z0-9_+-]+)?)(?![a-zA-Z0-9_/+-])))?`,
	"gi",
);

/** Fixed offset in minutes, or a formatter for a named zone. Undefined uses local time. */
type TimeZone = number | Intl.DateTimeFormat;

function parseTimeZone(raw: string | undefined): TimeZone | undefined {
	const text = raw?.trim();
	if (!text) return undefined;
	const fixed = /^(?:UTC|GMT)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(text);
	if (fixed) {
		if (!fixed[1]) return 0;
		const hours = Number(fixed[2]);
		const mins = fixed[3] ? Number(fixed[3]) : 0;
		if (hours > 14 || mins > 59) return undefined;
		const sign = fixed[1] === "-" ? -1 : 1;
		return sign * (hours * 60 + mins);
	}
	return Result.getOrUndefined(
		attempt(
			() =>
				new Intl.DateTimeFormat("en-US", {
					timeZone: text,
					year: "numeric",
					month: "2-digit",
					day: "2-digit",
					hour: "2-digit",
					minute: "2-digit",
					second: "2-digit",
					hourCycle: "h23",
				}),
		),
	);
}

function ianaParts(ms: number, zone: Intl.DateTimeFormat) {
	const parts = zone.formatToParts(new Date(ms));
	const get = (type: Intl.DateTimeFormatPartTypes): number =>
		Number(parts.find(part => part.type === type)?.value ?? 0);
	return {
		year: get("year"),
		month: get("month"),
		day: get("day"),
		hour: get("hour") % 24,
		minute: get("minute"),
		second: get("second"),
	};
}

function calendarDate(ms: number, tz: TimeZone | undefined): { year: number; month: number; day: number } {
	if (tz === undefined) {
		const d = new Date(ms);
		return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
	}
	if (typeof tz === "number") {
		const d = new Date(ms + tz * 60_000);
		return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
	}
	return ianaParts(ms, tz);
}

function zonedWallClockMs(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	second: number,
	tz: TimeZone | undefined,
): number | undefined {
	const check = new Date(Date.UTC(year, month - 1, day));
	if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day)
		return undefined;
	if (tz === undefined) return new Date(year, month - 1, day, hour, minute, second, 0).getTime();
	const target = Date.UTC(year, month - 1, day, hour, minute, second);
	if (typeof tz === "number") return target - tz * 60_000;
	const asUtc = (ms: number): number => {
		const p = ianaParts(ms, tz);
		return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
	};
	let guess = target - (asUtc(target) - target);
	guess = target - (asUtc(guess) - guess);
	return guess;
}

/**
 * Fallback parser for human-readable reset times in usage-limit error text (relative durations like
 * `"try again in 1h 42m"` and clock/date times like `"try again at 3:14 PM"` or `"resets Dec 15 at 3pm (UTC)"`).
 * Minute-granularity clock times round up by 1 minute so truncated timestamps (e.g. `3:14:38` -> `3:14`) do not wake
 * up early.
 */
function parseTextReset(message: string, now: number): string | undefined {
	for (const relative of message.matchAll(RELATIVE_CUE)) {
		if (!relative[1]) continue;
		let totalMs = 0;
		for (const part of relative[1].matchAll(DURATION_PART)) {
			const amount = Number(part[1]);
			const unit = DURATION_UNITS_MS[part[2]!.charAt(0).toLowerCase()];
			if (Number.isFinite(amount) && unit) totalMs += amount * unit;
		}
		if (totalMs > 0) return resetDate(now + totalMs);
	}

	const isoMatch = ISO_CUE.exec(message);
	if (isoMatch?.[1]) {
		const ms = Date.parse(isoMatch[1]);
		if (Number.isFinite(ms)) {
			const hasSeconds = /T\d{2}:\d{2}:\d{2}/.test(isoMatch[1]);
			return resetDate(ms + (hasSeconds ? 0 : 60_000));
		}
	}

	for (const match of message.matchAll(CLOCK_CUE)) {
		const [, monthName, dayStr, yearStr, hourStr, minuteStr, secondStr, amPm, shortHour, shortAmPm, zone, bareZone] =
			match;
		const meridiem = (amPm ?? shortAmPm)?.charAt(0).toLowerCase();
		const tz = parseTimeZone(zone ?? bareZone);

		let hour = Number(hourStr ?? shortHour);
		const minute = Number(minuteStr ?? 0);
		const second = Number(secondStr ?? 0);
		if (minute > 59 || second > 59) continue;
		if (meridiem) {
			if (hour < 1 || hour > 12) continue;
			hour = (hour % 12) + (meridiem === "p" ? 12 : 0);
		} else if (hour > 23) continue;

		const padMs = secondStr === undefined ? 60_000 : 0;
		const today = calendarDate(now, tz);

		const month = monthName ? MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1 : today.month;
		const day = dayStr ? Number(dayStr) : today.day;
		const year = yearStr ? Number(yearStr) : today.year;
		const first = zonedWallClockMs(year, month, day, hour, minute, second, tz);
		if (first !== undefined && (yearStr || first + padMs > now)) return resetDate(first + padMs);
		if (yearStr || (!monthName && first === undefined)) continue;

		// An implicit year rolls forward a year, a time alone rolls forward a day.
		const next = monthName ? { year: year + 1, month, day } : calendarDate(Date.UTC(year, month - 1, day + 1), 0);
		const base = zonedWallClockMs(next.year, next.month, next.day, hour, minute, second, tz);
		if (base !== undefined) return resetDate(base + padMs);
	}

	return undefined;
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
		resetDate(exhaustedReset(signals.limits ?? [], now)) ??
		parseTextReset(message, now);
	return { kind, message, ...(resetsAt ? { resetsAt } : {}) };
}
