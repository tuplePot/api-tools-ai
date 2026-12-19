/**
 * Reasoning efforts and "reasoning styles" — the provider protocols for
 * turning reasoning on/off. This is the only model knowledge that has to live
 * in code: which params a provider expects. Everything else about a model
 * (name, enabled, levels offered, default) is data, managed from Josh Vault.
 */

export const REASONING_EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const REASONING_EFFORT_INFO: Record<
	ReasoningEffort,
	{ label: string; description: string }
> = {
	none: { label: "Off", description: "No reasoning. Fastest responses." },
	low: { label: "Low", description: "Fast responses for simple tasks." },
	medium: { label: "Medium", description: "Balanced speed and reasoning." },
	high: { label: "High", description: "Deeper reasoning for complex tasks." },
	xhigh: {
		label: "Extra High",
		description: "Maximum reasoning for advanced tasks.",
	},
};

export function isReasoningEffort(v: unknown): v is ReasoningEffort {
	return (REASONING_EFFORTS as readonly unknown[]).includes(v);
}

/** Sorts efforts lightest → deepest and drops duplicates. */
export function sortEfforts(efforts: ReasoningEffort[]): ReasoningEffort[] {
	return REASONING_EFFORTS.filter((e) => efforts.includes(e));
}

/**
 * Reasoning tokens count toward the completion budget (verified on Groq:
 * `usage.completion_tokens` includes `reasoning_tokens`), so each effort gets
 * extra headroom on top of the tool's own output budget.
 */
export const REASONING_HEADROOM: Record<ReasoningEffort, number> = {
	none: 0,
	low: 2048,
	medium: 4096,
	high: 8192,
	xhigh: 16384,
};

export const REASONING_STYLE_IDS = [
	"none",
	"groq-effort",
	"groq-gpt-oss",
	"dashscope-thinking-off",
] as const;
export type ReasoningStyleId = (typeof REASONING_STYLE_IDS)[number];

export interface ReasoningStyle {
	id: ReasoningStyleId;
	label: string;
	description: string;
	/** The most a model of this style can offer; a model offers a subset. */
	supportedEfforts: ReasoningEffort[];
	params: (effort: ReasoningEffort) => Record<string, unknown>;
}

export const REASONING_STYLES: Record<ReasoningStyleId, ReasoningStyle> = {
	none: {
		id: "none",
		label: "No reasoning control",
		description: "Plain chat model. No reasoning parameters are sent.",
		supportedEfforts: ["none"],
		params: () => ({}),
	},
	"groq-effort": {
		id: "groq-effort",
		label: "Groq reasoning effort (Qwen-style)",
		description:
			'Sends reasoning_effort (none–high). Reasoning text is hidden from the answer with reasoning_format "hidden".',
		supportedEfforts: ["none", "low", "medium", "high"],
		params: (effort) =>
			effort === "none"
				? { reasoning_effort: "none" }
				: { reasoning_effort: effort, reasoning_format: "hidden" },
	},
	"groq-gpt-oss": {
		id: "groq-gpt-oss",
		label: "Groq GPT-OSS",
		description:
			"Sends reasoning_effort (low–high; cannot be turned off) and excludes reasoning text.",
		supportedEfforts: ["low", "medium", "high"],
		params: (effort) => ({
			reasoning_effort: effort,
			include_reasoning: false,
		}),
	},
	"dashscope-thinking-off": {
		id: "dashscope-thinking-off",
		label: "DashScope thinking off",
		description:
			"Forces enable_thinking=false (GLM/Qwen on DashScope). Reasoning is not adjustable.",
		supportedEfforts: ["none"],
		params: () => ({ enable_thinking: false }),
	},
};

export function isReasoningStyleId(v: unknown): v is ReasoningStyleId {
	return (REASONING_STYLE_IDS as readonly unknown[]).includes(v);
}
