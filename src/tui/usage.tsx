import type { ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { createSignal, For, onCleanup, Show } from "solid-js";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.ts";
import { errorMessage } from "../fsutil.ts";
import type { ModelSource } from "../models.ts";
import type { UsageReport } from "../usage.ts";
import type { Shortcut } from "./keys.ts";
import { PickerLine, PickerList, type PickerViewProps } from "./picker-list.tsx";
import { COLORS } from "./style.ts";

function UsageReset(props: { reset: number; now: number }) {
	const time = new Date(props.reset * 1000);
	const date = time.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const minutes = Math.ceil((time.getTime() - props.now) / 60000);
	const hours = Math.floor(minutes / 60);
	const remaining =
		minutes <= 0
			? "reset due"
			: minutes < 60
				? `in ${minutes}m`
				: hours < 24
					? `in ${hours}h ${minutes % 60}m`
					: `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
	return <span style={{ fg: COLORS.dim }}>{`  Resets ${date} · ${remaining}`}</span>;
}

function CheckingUsage() {
	const [frame, setFrame] = createSignal(0);
	const timer = setInterval(() => setFrame(i => (i + 1) % 10), 100);
	onCleanup(() => clearInterval(timer));
	return (
		<PickerLine>
			<span style={{ fg: COLORS.cyan }}>{`${"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[frame()]} Checking usage…`}</span>
		</PickerLine>
	);
}

function Reports(props: { reports: readonly UsageReport[]; width: number }) {
	const now = Date.now();
	const labelWidth = Math.max(
		6,
		...props.reports.flatMap(report => report.limits.map(limit => stringWidth(displaySafe(limit.window)))),
	);
	const compact = () => props.width < labelWidth + 70;
	const cells = () => (compact() ? 10 : 16);
	return (
		<For each={props.reports}>
			{report => (
				<>
					<text fg={COLORS.blue}>
						<b>{displaySafe(report.label)}</b>
					</text>
					<For each={report.limits}>
						{limit => {
							const left = Math.max(0, Math.min(100, 100 - limit.used));
							const filled = () => Math.round((left * cells()) / 100);
							const label = displaySafe(limit.window);
							const color = left <= 10 ? COLORS.red : left <= 25 ? COLORS.yellow : COLORS.green;
							return (
								<text fg={COLORS.text}>
									<span>{`  ${label}${" ".repeat(compact() ? 0 : labelWidth - stringWidth(label))}  `}</span>
									<span style={{ fg: color }}>{"█".repeat(filled())}</span>
									<span style={{ fg: COLORS.dim }}>{"░".repeat(cells() - filled())}</span>
									<span style={{ fg: color }}>{`  ${String(left).padStart(3)}% left`}</span>
									{limit.reset ? (
										<>
											<Show when={compact()}>
												<br />
											</Show>
											<UsageReset reset={limit.reset} now={now} />
										</>
									) : undefined}
								</text>
							);
						}}
					</For>
					{report.note || !report.limits.length ? (
						<text fg={COLORS.dim}>{"  " + displaySafe(report.note || "No plan limits reported")}</text>
					) : undefined}
				</>
			)}
		</For>
	);
}

export class UsagePicker {
	#request = createSignal<AbortController>();
	#result = createSignal<UsageReport[] | string>();
	#scroll: ScrollBoxRenderable | undefined;
	#done: () => void;

	constructor(done: () => void) {
		this.#done = done;
	}

	get active() {
		return !!this.#request[0]();
	}

	async show(read: ModelSource["usage"]) {
		this.close();
		const request = new AbortController();
		this.#result[1](undefined);
		this.#request[1](request);
		if (!read) {
			this.#result[1]("Account usage unavailable in this pane");
			return;
		}
		try {
			const reports = await read(request.signal);
			if (!request.signal.aborted) this.#result[1](reports.length ? reports : "No plan limits reported");
		} catch (error) {
			if (!request.signal.aborted) this.#result[1](displaySafe(errorMessage(error)));
		}
	}

	close() {
		this.#request[0]()?.abort();
		this.#request[1](undefined);
		this.#scroll = undefined;
	}

	key({ name, ctrl }: Shortcut) {
		if (name === "escape" || name === "return" || name === "enter" || (ctrl && name === "c")) {
			this.close();
			this.#done();
		} else if (name === "down" || name === "up") this.#scroll?.scrollBy(name === "down" ? 1 : -1);
	}

	View = (props: PickerViewProps) => {
		const size = useTerminalDimensions();
		const [rows, setRows] = createSignal(1);
		const budget = () => Math.max(1, Math.min(12, size().height - 10));
		return (
			<PickerList visible={this.active} zIndex={props.zIndex ?? 0}>
				<PickerLine>
					<b>Account usage</b>
					<span style={{ fg: COLORS.dim }}>{rows() > budget() ? "  ↑↓ scroll · Esc close" : "  Esc close"}</span>
				</PickerLine>
				<scrollbox
					ref={node => {
						this.#scroll = node;
						setRows(1);
					}}
					height={Math.min(rows(), budget())}
					flexGrow={0}
				>
					<box
						flexShrink={0}
						onSizeChange={function () {
							setRows(Math.max(1, this.height));
						}}
					>
						<Show when={this.#result[0]()} keyed fallback={<CheckingUsage />}>
							{(result: UsageReport[] | string) =>
								typeof result === "string" ? (
									<text fg={COLORS.yellow}>{result}</text>
								) : (
									<Reports reports={result} width={size().width} />
								)
							}
						</Show>
					</box>
				</scrollbox>
			</PickerList>
		);
	};
}
