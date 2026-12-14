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

const DURATION_UNITS_MS: Record<string, number> = {
	d: 86_400_000,
	day: 86_400_000,
	days: 86_400_000,
	h: 3_600_000,
	hr: 3_600_000,
	hrs: 3_600_000,
	hour: 3_600_000,
	hours: 3_600_000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	minute: 60_000,
	minutes: 60_000,
	s: 1_000,
	sec: 1_000,
	secs: 1_000,
	second: 1_000,
	seconds: 1_000,
};

const RELATIVE_CUE =
	/\b(?:try again|retry|resets?|available)\s+(?:in|after)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-zA-Z])(?:\s*(?:,|and)?\s*)?)+)/gi;
const DURATION_PART = /(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-zA-Z])/gi;

const ISO_CUE =
	/\b(?:(?:try again|retry|available)\s+(?:at|on|after)|resets?(?:\s+(?:at|on))?)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))(?![\d:a-zA-Z])/i;

const MONTHS: Record<string, number> = {
	jan: 1,
	january: 1,
	feb: 2,
	february: 2,
	mar: 3,
	march: 3,
	apr: 4,
	april: 4,
	may: 5,
	jun: 6,
	june: 6,
	jul: 7,
	july: 7,
	aug: 8,
	august: 8,
	sep: 9,
	sept: 9,
	september: 9,
	oct: 10,
	october: 10,
	nov: 11,
	november: 11,
	dec: 12,
	december: 12,
};

const MONTH_PATTERN =
	"Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";

const CLOCK_CUE = new RegExp(
	`\\b(?:(?:try again|retry|available)\\s+(?:at|on|after)|resets?(?:\\s+(?:at|on))?)\\s+` +
		`(?:(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?:,?\\s+|,\\s*)(?:at\\s+)?)?` +
		`(?:(\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?:\\s*(a\\.?m\\.?|p\\.?m\\.?))?|(\\d{1,2})\\s*(a\\.?m\\.?|p\\.?m\\.?))(?![\\d:a-zA-Z])` +
		`(?:\\s*(?:\\(([^)]+)\\)|((?:UTC|GMT)(?:[+-]\\d{1,2}(?::?\\d{2})?)?|[A-Za-z]+\\/[A-Za-z0-9_+-]+(?:\\/[A-Za-z0-9_+-]+)?)(?![a-zA-Z0-9_/+-])))?`,
	"gi",
);

type TimeZone =
	| { readonly kind: "offset"; readonly minutes: number }
	| { readonly kind: "iana"; readonly zone: string };

function parseTimeZone(raw: string | undefined): TimeZone | undefined {
	const text = raw?.trim();
	if (!text) return undefined;
	const fixed = /^(?:UTC|GMT)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(text);
	if (fixed) {
		if (!fixed[1]) return { kind: "offset", minutes: 0 };
		const hours = Number(fixed[2]);
		const mins = fixed[3] ? Number(fixed[3]) : 0;
		if (hours > 14 || mins > 59) return undefined;
		const sign = fixed[1] === "-" ? -1 : 1;
		return { kind: "offset", minutes: sign * (hours * 60 + mins) };
	}
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: text });
		return { kind: "iana", zone: text };
	} catch {
		return undefined;
	}
}

function ianaParts(
	ms: number,
	zone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(ms));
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
	if (!tz) {
		const d = new Date(ms);
		return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
	}
	if (tz.kind === "offset") {
		const d = new Date(ms + tz.minutes * 60_000);
		return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
	}
	const { year, month, day } = ianaParts(ms, tz.zone);
	return { year, month, day };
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
	if (!tz) return new Date(year, month - 1, day, hour, minute, second, 0).getTime();
	if (tz.kind === "offset") return Date.UTC(year, month - 1, day, hour, minute, second) - tz.minutes * 60_000;
	const target = Date.UTC(year, month - 1, day, hour, minute, second);
	const asUtc = (ms: number): number => {
		const p = ianaParts(ms, tz.zone);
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
			const unit = DURATION_UNITS_MS[part[2]!.toLowerCase()];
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
		const monthName = match[1]?.toLowerCase();
		const dayStr = match[2];
		const yearStr = match[3];
		const hourStr = match[4] ?? match[8];
		const minuteStr = match[5];
		const secondStr = match[6];
		const meridiem = (match[7] ?? match[9])?.replace(/\./g, "").toLowerCase();
		const tz = parseTimeZone(match[10] ?? match[11]);

		let hour = Number(hourStr);
		const minute = minuteStr === undefined ? 0 : Number(minuteStr);
		const second = secondStr === undefined ? 0 : Number(secondStr);
		if (minute > 59 || second > 59) continue;
		if (meridiem) {
			if (hour < 1 || hour > 12) continue;
			if (meridiem === "am") hour = hour === 12 ? 0 : hour;
			else hour = hour === 12 ? 12 : hour + 12;
		} else if (hour > 23) {
			continue;
		}

		const padMs = secondStr === undefined ? 60_000 : 0;
		const today = calendarDate(now, tz);

		if (monthName && dayStr) {
			const month = MONTHS[monthName];
			const day = Number(dayStr);
			if (!month || day < 1 || day > 31) continue;
			if (yearStr) {
				const base = zonedWallClockMs(Number(yearStr), month, day, hour, minute, second, tz);
				if (base !== undefined) return resetDate(base + padMs);
				continue;
			}
			const thisYear = zonedWallClockMs(today.year, month, day, hour, minute, second, tz);
			if (thisYear !== undefined && thisYear + padMs > now) return resetDate(thisYear + padMs);
			const nextYear = zonedWallClockMs(today.year + 1, month, day, hour, minute, second, tz);
			if (nextYear !== undefined) return resetDate(nextYear + padMs);
			continue;
		}

		const todayBase = zonedWallClockMs(today.year, today.month, today.day, hour, minute, second, tz);
		if (todayBase === undefined) continue;
		if (todayBase + padMs > now) return resetDate(todayBase + padMs);
		const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
		const nextBase = zonedWallClockMs(
			tomorrow.getUTCFullYear(),
			tomorrow.getUTCMonth() + 1,
			tomorrow.getUTCDate(),
			hour,
			minute,
			second,
			tz,
		);
		if (nextBase !== undefined) return resetDate(nextBase + padMs);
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
