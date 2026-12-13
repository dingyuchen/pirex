import type { ModelChoice } from "./agents/types.js";
import type { Catalog } from "./models.js";

/** Direct /model selections prefer an exact ID over a resolved alias. */
export function directModel(catalog: Catalog, id: string): ModelChoice {
	const choice =
		catalog.models.find(m => m.id === id) ?? catalog.models.find(m => m.resolved === id && m.id !== "default");
	if (!choice) throw new Error(`${catalog.provider} does not offer "${id}". Try /model ${catalog.provider}`);
	return choice;
}

export function modelEffort(row: ModelChoice, effort = row.effort): string | undefined {
	if (effort && row.efforts?.includes(effort)) return effort;
	if (row.defaultEffort && row.efforts?.includes(row.defaultEffort)) return row.defaultEffort;
	return row.efforts?.length === 1 ? row.efforts[0] : undefined;
}
