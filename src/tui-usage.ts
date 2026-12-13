import { displaySafe } from "./attachments.js";
import { span, type Span } from "./tui-style.js";
import type { UsageReport } from "./usage.js";

function countdown(ms: number): string {
	const minutes = Math.ceil(ms / 60000);
	if (minutes <= 0) return "reset due";
	if (minutes < 60) return `in ${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `in ${hours}h ${minutes % 60}m` : `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function usageLines(reports: UsageReport[], width: number, now = Date.now()): Span[][] {
	const lines: Span[][] = [];
	const labelWidth = Math.max(6, ...reports.flatMap(r => r.limits.map(l => displaySafe(l.window).length)));
	const compact = width < labelWidth + 70;
	const cells = compact ? 10 : 16;
	for (const report of reports) {
		lines.push([span(displaySafe(report.label), "blue", { bold: true })]);
		if (!report.limits.length && !report.note) lines.push([span("  No plan limits reported", "dim")]);
		for (const limit of report.limits) {
			const left = Math.max(0, Math.min(100, 100 - limit.used));
			const color = left <= 10 ? "red" : left <= 25 ? "yellow" : "green";
			const filled = Math.round((left * cells) / 100);
			const label = displaySafe(limit.window);
			const meter = [
				span("  " + label.padEnd(compact ? label.length : labelWidth) + "  "),
				span("█".repeat(filled), color),
				span("░".repeat(cells - filled), "dim"),
				span(`  ${String(left).padStart(3)}% left`, color),
			];
			lines.push(meter);
			if (limit.reset) {
				const time = new Date(limit.reset * 1000);
				const date = time.toLocaleString("en-US", {
					month: "short",
					day: "numeric",
					hour: "2-digit",
					minute: "2-digit",
					hourCycle: "h23",
				});
				const timing = span(`  Resets ${date} · ${countdown(time.getTime() - now)}`, "dim");
				if (compact) lines.push([timing]);
				else meter.push(timing);
			}
		}
		if (report.note) lines.push([span("  " + displaySafe(report.note), "dim")]);
	}
	return lines;
}
