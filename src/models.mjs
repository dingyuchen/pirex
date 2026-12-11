// Model catalog and validation.
//
// The catalog holds pi-ai's built-in providers (credentials resolve from the environment, e.g. OPENAI_API_KEY) plus
// the deterministic `pirex-offline` provider (and its credentialed twin `pirex-offline-keyed`, for tests). Model references are written `provider/modelId`; the model ID may
// itself contain `/` (OpenRouter), so the first segment names the provider only when it is a registered provider.
import { createModels } from "@earendil-works/pi-ai";
import { createOfflineProvider, OFFLINE_PROVIDER } from "./offline-provider.mjs";

export class ModelSelectionError extends Error {
	constructor(message) {
		super(message);
		this.name = "ModelSelectionError";
	}
}

let cached;

/** The process-wide `Models` collection. Built-in providers load lazily unless `offlineOnly`. */
export async function loadModels({ offlineOnly = process.env.PIREX_OFFLINE_ONLY === "1" } = {}) {
	if (cached) return cached;
	const models = createModels();
	if (!offlineOnly) {
		const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
		for (const provider of builtinProviders()) models.setProvider(provider);
	}
	models.setProvider(createOfflineProvider().provider);
	models.setProvider(createOfflineProvider({ keyed: true }).provider);
	cached = models;
	return models;
}

/** Parse `provider/modelId` (or a bare model ID with `defaultProvider`) into a `ModelRef`. */
export function parseModelRef(spec, models, defaultProvider) {
	if (typeof spec !== "string" || spec.trim() === "") throw new ModelSelectionError("Empty model reference");
	const text = spec.trim();
	const slash = text.indexOf("/");
	if (slash > 0) {
		const provider = text.slice(0, slash);
		if (models.getProvider(provider)) return { provider, modelId: text.slice(slash + 1) };
	}
	if (!defaultProvider) {
		throw new ModelSelectionError(`Model "${text}" names no registered provider; write provider/modelId`);
	}
	return { provider: defaultProvider, modelId: text };
}

export const formatModelRef = (ref) => `${ref.provider}/${ref.modelId}`;

/**
 * Check that `ref` names a chat model in the catalog whose provider has complete auth configuration. Throws
 * `ModelSelectionError` with a reason; returns the pi-ai model otherwise.
 */
export async function validateModel(models, ref) {
	const provider = models.getProvider(ref.provider);
	if (!provider) {
		throw new ModelSelectionError(`Unknown provider "${ref.provider}"`);
	}
	const model = models.getModel(ref.provider, ref.modelId);
	if (!model) {
		const known = models
			.getModels(ref.provider)
			.slice(0, 8)
			.map((m) => m.id)
			.join(", ");
		throw new ModelSelectionError(
			`Unknown model "${formatModelRef(ref)}"${known ? ` (provider offers e.g. ${known})` : ""}`,
		);
	}
	if (ref.provider !== OFFLINE_PROVIDER) {
		const auth = await models.checkAuth(ref.provider);
		if (!auth) {
			throw new ModelSelectionError(
				`Provider "${ref.provider}" has no credentials configured (set its API key environment variable)`,
			);
		}
	}
	return model;
}

/** Resolve the child model of one delegation: per-delegation override, else the run's child default, else the parent's. */
export function selectChildModel(models, { override, childDefault, parent }) {
	if (override) return parseModelRef(override, models, (childDefault ?? parent).provider);
	return childDefault ?? parent;
}
