import type OpenAI from "openai";
import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import type { Stream } from "openai/streaming";
import { outputBudget, reasoningParams, type Target } from "./models";
import { clientFor } from "./providers";

export {
	type AiConfigSnapshot,
	availableModels,
	findModel,
	type ModelDef,
	ModelSelectionError,
	publicCatalog,
	type RequestSelection,
	resolveTarget,
	type Selection,
	type Target,
} from "./models";
export {
	isReasoningEffort,
	REASONING_EFFORTS,
	type ReasoningEffort,
} from "./reasoning";

export interface Usage {
	tokensIn: number;
	tokensOut: number;
}

function usageFrom(u: OpenAI.CompletionUsage | undefined): Usage {
	return {
		tokensIn: u?.prompt_tokens ?? 0,
		tokensOut: u?.completion_tokens ?? 0,
	};
}

interface TextArgs {
	/** Resolved model + reasoning effort (see `resolveTarget`). */
	target: Target;
	system: string;
	prompt: string;
	/** Budget for the answer itself; reasoning headroom is added on top. */
	maxTokens?: number;
}

/**
 * The parts of a request every helper shares: provider model name, output
 * budget, and the reasoning params for the chosen effort. Model-specific
 * knowledge stays in the registry (`models.ts`).
 */
function baseParams({ target, maxTokens }: TextArgs) {
	return {
		model: target.model.providerModel,
		max_tokens: outputBudget(target, maxTokens),
		...reasoningParams(target),
	};
}

/** Free-form text completion. */
export async function generateText(
	args: TextArgs,
): Promise<{ text: string; usage: Usage }> {
	const res = await clientFor(
		args.target.model.provider,
		args.target.apiKey,
	).chat.completions.create({
		...baseParams(args),
		messages: [
			{ role: "system", content: args.system },
			{ role: "user", content: args.prompt },
		],
	} as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming);
	return {
		text: res.choices[0]?.message?.content ?? "",
		usage: usageFrom(res.usage),
	};
}

/**
 * Structured JSON completion.
 * Uses OpenAI-compatible JSON mode; the schema is embedded in the prompt.
 * The caller is responsible for validating the parsed object against its schema.
 */
export async function generateObject(
	args: TextArgs & { schema: unknown },
): Promise<{ object: unknown; usage: Usage }> {
	const system = `${args.system}\n\nBalas HANYA dengan satu objek JSON valid yang sesuai skema berikut. Jangan sertakan teks lain, penjelasan, atau blok markdown.\n\nSkema JSON:\n${JSON.stringify(args.schema)}`;
	const res = await clientFor(
		args.target.model.provider,
		args.target.apiKey,
	).chat.completions.create({
		...baseParams(args),
		messages: [
			{ role: "system", content: system },
			{ role: "user", content: args.prompt },
		],
		response_format: { type: "json_object" },
	} as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming);
	const content = res.choices[0]?.message?.content ?? "";
	return { object: JSON.parse(content), usage: usageFrom(res.usage) };
}

/**
 * Streaming text completion. Returns the raw OpenAI stream; the final chunk
 * carries usage because stream_options.include_usage is enabled.
 */
export function streamText(
	args: TextArgs,
): Promise<Stream<ChatCompletionChunk>> {
	return clientFor(
		args.target.model.provider,
		args.target.apiKey,
	).chat.completions.create({
		...baseParams(args),
		messages: [
			{ role: "system", content: args.system },
			{ role: "user", content: args.prompt },
		],
		stream: true,
		stream_options: { include_usage: true },
	} as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming);
}
