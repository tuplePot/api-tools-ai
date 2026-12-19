import { t } from "elysia";

export const ToolsModel = {
	runBody: t.Unknown(),
	/**
	 * Optional model selection, as query params so the body stays the tool's
	 * own input (validated against the skill schema). Omitted → the server
	 * default for the tool's tier and the model's default effort.
	 */
	runQuery: t.Object({
		model: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
		reasoningEffort: t.Optional(t.String({ minLength: 1, maxLength: 20 })),
		/** Client feature id; its saved model choice applies when no model is given. */
		feature: t.Optional(t.String({ minLength: 1, maxLength: 40 })),
	}),
	runArgs: t.Object({
		toolId: t.String(),
		input: t.Unknown(),
		userId: t.String(),
		model: t.Optional(t.String()),
		reasoningEffort: t.Optional(t.String()),
		feature: t.Optional(t.String()),
	}),
	runResponse: t.Object({
		runId: t.String(),
		toolId: t.String(),
		output: t.Unknown(),
		cached: t.Boolean(),
		latencyMs: t.Number(),
		/** Registry id of the model that produced the output. */
		model: t.String(),
		reasoningEffort: t.String(),
	}),
	toolSummary: t.Object({
		id: t.String(),
		name: t.String(),
		description: t.String(),
		tier: t.Union([t.Literal("fast"), t.Literal("smart")]),
		mode: t.Literal("sync"),
		version: t.String(),
		maxInputChars: t.Number(),
		inputSchema: t.Unknown(),
	}),
	notFound: t.Literal("Tool not found"),
} as const;

export type ToolsModel = {
	[k in keyof typeof ToolsModel]: (typeof ToolsModel)[k]["static"];
};
