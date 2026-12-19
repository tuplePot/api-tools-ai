import { PROVIDERS, type ProviderId } from "./providers";
import {
	isReasoningEffort,
	REASONING_EFFORT_INFO,
	REASONING_EFFORTS,
	REASONING_HEADROOM,
	REASONING_STYLES,
	type ReasoningEffort,
	type ReasoningStyleId,
} from "./reasoning";

/**
 * Model catalog logic. Models are data (managed from Josh Vault and stored in
 * MongoDB); every function here works on an immutable config snapshot, so the
 * request path, the public catalog and the admin API agree by construction.
 */

export type ModelSpeed = "fastest" | "fast" | "balanced" | "thorough";

export interface ModelDef {
	/** Stable public id clients send. Never reuse for another model. */
	id: string;
	name: string;
	provider: ProviderId;
	/** Model name as the provider's API expects it. */
	providerModel: string;
	vendor: string;
	description: string;
	recommendedFor: string;
	strengths: string[];
	speed: ModelSpeed;
	contextWindow: number;
	/** Provider's hard cap on completion tokens (reasoning included). */
	maxOutputTokens: number;
	reasoning: {
		style: ReasoningStyleId;
		/** Levels offered to users: a subset of the style's, lightest first. */
		efforts: ReasoningEffort[];
		default: ReasoningEffort;
	};
	/** Disabled models are hidden from every picker and rejected on requests. */
	enabled: boolean;
}

export interface Selection {
	model: string;
	reasoningEffort: ReasoningEffort;
}

/** Everything a request needs, read once per request (cached by AiConfig). */
export interface AiConfigSnapshot {
	/** All models, in display order — including disabled ones. */
	models: ModelDef[];
	/** Usable key per provider (stored, else env fallback). */
	providerKeys: Partial<Record<ProviderId, string>>;
	/** The default for every feature without its own choice. */
	defaultSelection: Selection | null;
	/** Per-feature choices, keyed by the client's feature id. */
	featureOverrides: Record<string, Selection>;
}

// ── First-run seed ────────────────────────────────────────────────────────────

/** Inserted once into an empty catalog. Edit/disable/delete them from Josh Vault. */
export const SEED_MODELS: ModelDef[] = [
	{
		id: "qwen3.8-27b",
		name: "Qwen 3.8 27B",
		provider: "groq",
		providerModel: "qwen/qwen3.8-27b",
		vendor: "Alibaba",
		description:
			"Fast all-rounder with strong multilingual writing, including Indonesian.",
		recommendedFor: "Everyday writing fixes, rewrites and vocabulary cards.",
		strengths: ["Multilingual", "Writing", "Fast"],
		speed: "fastest",
		contextWindow: 131072,
		maxOutputTokens: 16384,
		reasoning: {
			style: "groq-effort",
			efforts: ["none", "low", "medium", "high"],
			default: "none",
		},
		enabled: true,
	},
	{
		id: "gpt-oss-120b",
		name: "GPT-OSS 120B",
		provider: "groq",
		providerModel: "openai/gpt-oss-120b",
		vendor: "OpenAI",
		description:
			"OpenAI's open-weight reasoning model. The strongest reasoner here, a little slower.",
		recommendedFor: "Complex rewrites, task planning and tricky grammar.",
		strengths: ["Reasoning", "Structured output", "Long output"],
		speed: "balanced",
		contextWindow: 131072,
		maxOutputTokens: 65536,
		reasoning: {
			style: "groq-gpt-oss",
			efforts: ["low", "medium", "high"],
			default: "low",
		},
		enabled: true,
	},
	{
		id: "gpt-oss-20b",
		name: "GPT-OSS 20B",
		provider: "groq",
		providerModel: "openai/gpt-oss-20b",
		vendor: "OpenAI",
		description: "A smaller, quicker sibling of GPT-OSS 120B.",
		recommendedFor: "Quick checks that still benefit from some reasoning.",
		strengths: ["Reasoning", "Low latency"],
		speed: "fast",
		contextWindow: 131072,
		maxOutputTokens: 65536,
		reasoning: {
			style: "groq-gpt-oss",
			efforts: ["low", "medium", "high"],
			default: "low",
		},
		enabled: true,
	},
	{
		id: "glm-5.2",
		name: "GLM 5.2",
		provider: "dashscope",
		providerModel: "glm-5.2",
		vendor: "Zhipu AI",
		description: "Capable general model served through Alibaba DashScope.",
		recommendedFor: "General writing tasks.",
		strengths: ["General", "Writing"],
		speed: "balanced",
		contextWindow: 131072,
		maxOutputTokens: 16384,
		reasoning: {
			style: "dashscope-thinking-off",
			efforts: ["none"],
			default: "none",
		},
		enabled: true,
	},
];

// ── Availability ──────────────────────────────────────────────────────────────

export function findModel(
	snapshot: AiConfigSnapshot,
	idOrProviderModel: string,
): ModelDef | undefined {
	return snapshot.models.find(
		(m) => m.id === idOrProviderModel || m.providerModel === idOrProviderModel,
	);
}

/** Enabled and its provider has a key. */
export function isModelAvailable(
	snapshot: AiConfigSnapshot,
	model: ModelDef,
): boolean {
	return model.enabled && Boolean(snapshot.providerKeys[model.provider]);
}

export function availableModels(snapshot: AiConfigSnapshot): ModelDef[] {
	return snapshot.models.filter((m) => isModelAvailable(snapshot, m));
}

function supports(model: ModelDef, effort: ReasoningEffort) {
	return model.reasoning.efforts.includes(effort);
}

/** A saved selection that still applies, with its effort made valid. */
function applicable(
	snapshot: AiConfigSnapshot,
	sel: Selection | null | undefined,
): { model: ModelDef; effort: ReasoningEffort } | null {
	if (!sel) return null;
	const model = findModel(snapshot, sel.model);
	if (!model || !isModelAvailable(snapshot, model)) return null;
	return {
		model,
		effort: supports(model, sel.reasoningEffort)
			? sel.reasoningEffort
			: model.reasoning.default,
	};
}

/** The effective default: configured default if usable, else the first available model. */
export function effectiveDefault(
	snapshot: AiConfigSnapshot,
): { model: ModelDef; effort: ReasoningEffort } | null {
	const configured = applicable(snapshot, snapshot.defaultSelection);
	if (configured) return configured;
	const first = availableModels(snapshot)[0];
	return first ? { model: first, effort: first.reasoning.default } : null;
}

// ── Resolution ────────────────────────────────────────────────────────────────

export class ModelSelectionError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 503 = 400,
	) {
		super(message);
		this.name = "ModelSelectionError";
	}
}

/** A model + effort known to be valid together, plus the key to call it with. */
export interface Target {
	model: ModelDef;
	effort: ReasoningEffort;
	apiKey: string;
}

export interface RequestSelection {
	/** Explicit model — validated strictly (400 if unusable). */
	model?: string;
	reasoningEffort?: string;
	/** Client feature id: its saved choice applies when no model is given. */
	feature?: string;
}

/**
 * explicit model → feature's saved choice → default → first available.
 * Explicit choices are strict (a bad model/effort is a 400, never silently
 * swapped). Saved choices that no longer apply (model disabled, key removed)
 * fall through to the next level, so a config change never breaks requests.
 */
export function resolveTarget(
	snapshot: AiConfigSnapshot,
	{ model: modelId, reasoningEffort, feature }: RequestSelection,
): Target {
	let model: ModelDef;
	let effort: ReasoningEffort;

	if (modelId) {
		const found = findModel(snapshot, modelId);
		if (!found) throw new ModelSelectionError(`Unknown model: ${modelId}`);
		if (!isModelAvailable(snapshot, found))
			throw new ModelSelectionError(`Model not available: ${modelId}`);
		model = found;
		effort = model.reasoning.default;
	} else {
		const chosen =
			(feature && applicable(snapshot, snapshot.featureOverrides[feature])) ||
			effectiveDefault(snapshot);
		if (!chosen)
			throw new ModelSelectionError(
				"No AI model is available. Enable a model and add its provider's API key in Josh Vault → Settings → AI.",
				503,
			);
		model = chosen.model;
		effort = chosen.effort;
	}

	if (reasoningEffort !== undefined) {
		if (
			!isReasoningEffort(reasoningEffort) ||
			!supports(model, reasoningEffort)
		)
			throw new ModelSelectionError(
				`Reasoning effort "${reasoningEffort}" is not supported by ${model.name}. Supported: ${model.reasoning.efforts.join(", ")}`,
			);
		effort = reasoningEffort;
	}

	const apiKey = snapshot.providerKeys[model.provider];
	if (!apiKey)
		throw new ModelSelectionError(`Model not available: ${model.id}`);
	return { model, effort, apiKey };
}

/** Provider params for the target's reasoning effort. */
export function reasoningParams(
	target: Pick<Target, "model" | "effort">,
): Record<string, unknown> {
	return REASONING_STYLES[target.model.reasoning.style].params(target.effort);
}

/**
 * The tool's output budget plus reasoning headroom, capped at the model's
 * limit. No base budget = the model's full limit (same as sending none).
 */
export function outputBudget(
	target: Pick<Target, "model" | "effort">,
	base: number | undefined,
): number {
	const cap = target.model.maxOutputTokens;
	if (base === undefined) return cap;
	return Math.min(cap, base + REASONING_HEADROOM[target.effort]);
}

// ── Validation (admin writes) ─────────────────────────────────────────────────

/** Checks a model's reasoning config against its style. Returns an error or null. */
export function reasoningConfigError(
	reasoning: ModelDef["reasoning"],
): string | null {
	const style = REASONING_STYLES[reasoning.style];
	if (reasoning.efforts.length === 0)
		return "Pick at least one reasoning level";
	const unsupported = reasoning.efforts.filter(
		(e) => !style.supportedEfforts.includes(e),
	);
	if (unsupported.length)
		return `${style.label} does not support: ${unsupported.join(", ")}`;
	if (!reasoning.efforts.includes(reasoning.default))
		return "The default reasoning level must be one of the offered levels";
	return null;
}

// ── Public catalog (GET /v1/models) ───────────────────────────────────────────

export function publicModel(m: ModelDef) {
	return {
		id: m.id,
		name: m.name,
		provider: m.provider,
		providerName: PROVIDERS[m.provider].name,
		vendor: m.vendor,
		description: m.description,
		recommendedFor: m.recommendedFor,
		strengths: m.strengths,
		speed: m.speed,
		contextWindow: m.contextWindow,
		maxOutputTokens: m.maxOutputTokens,
		reasoning: { efforts: m.reasoning.efforts, default: m.reasoning.default },
	};
}

export function publicCatalog(snapshot: AiConfigSnapshot) {
	const def = effectiveDefault(snapshot);
	const defaultSelection = def
		? { model: def.model.id, reasoningEffort: def.effort }
		: null;
	return {
		/** The effective default (always usable), or null with no models. */
		default: defaultSelection,
		/** As saved — differs from `default` when the saved one no longer applies. */
		configuredDefault: snapshot.defaultSelection,
		/** Saved per-feature choices (may reference models no longer offered). */
		featureOverrides: snapshot.featureOverrides,
		/** Kept for older clients: both tiers now share the default. */
		defaults: { fast: def?.model.id ?? null, smart: def?.model.id ?? null },
		reasoningEfforts: REASONING_EFFORTS.map((id) => ({
			id,
			...REASONING_EFFORT_INFO[id],
		})),
		models: availableModels(snapshot).map(publicModel),
	};
}
