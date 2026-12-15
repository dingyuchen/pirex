import { Index, Show, createMemo } from "solid-js";
import type { JSX } from "@opentui/solid";
import { COLORS, spanHref, type ColorName, type Span } from "./style.js";

/** Render styled fragments inline inside an OpenTUI text element. */
export function Spans(props: {
	readonly spans: readonly Span[];
	readonly color?: ColorName | undefined;
	readonly focus?: Span["destination"];
}): JSX.Element {
	return (
		<Index each={props.spans}>
			{part => {
				const href = createMemo(() => spanHref(part()));
				const style = createMemo(() => {
					const current = part();
					const focused = props.focus !== undefined && current.destination === props.focus;
					return {
						fg: focused ? COLORS.bg : COLORS[current.color ?? props.color ?? "text"],
						bg: focused ? COLORS.blue : undefined,
						bold: current.bold,
						italic: current.italic,
						strikethrough: current.strike,
						underline: !!href(),
					};
				});
				return (
					<Show when={href()} keyed fallback={<span style={style()}>{part().text}</span>}>
						{(url: string) => (
							<a href={url} style={style()}>
								{part().text}
							</a>
						)}
					</Show>
				);
			}}
		</Index>
	);
}
