// A source install can be invoked from a workspace with its own bunfig, or no bunfig at all.
declare const PIREX_COMPILED: boolean | undefined;
export async function loadUI() {
	if (typeof PIREX_COMPILED === "undefined") {
		const { ensureSolidTransformPlugin } = await import("@opentui/solid/bun-plugin");
		ensureSolidTransformPlugin();
	}
	return import("./index.tsx");
}
