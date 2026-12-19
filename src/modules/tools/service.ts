import { randomUUID } from "node:crypto";
import { status } from "elysia";
import { APIError } from "openai";
import { buildCacheKey, Cache } from "../../utils/cache";
import { RunModel } from "../../utils/db";
import {
	generateObject,
	generateText,
	ModelSelectionError,
	type RequestSelection,
	resolveTarget,
	streamText,
	type Target,
} from "../../utils/llm";
import { check, formatErrors } from "../../utils/validate";
import { AiConfig } from "../ai-config/service";
import type { ToolsModel } from "./model";
import { Registry } from "./registry";

function splitIntoChunks(text: string, chunkSize: number): string[] {
	if (text.length <= chunkSize) return [text];
	const parts = text.split("\n\n");
	const chunks: string[] = [];
	let cur = "";
	for (const p of parts) {
		const candidate = cur ? `${cur}\n\n${p}` : p;
		if (cur && candidate.length > chunkSize) {
			chunks.push(cur);
			cur = p;
		} else {
			cur = candidate;
		}
	}
	if (cur) chunks.push(cur);
	return chunks;
}

function estimateMaxTokens(promptLength: number): number {
	// Output for text-mode tools is roughly same length as input
	return Math.min(8192, Math.max(1024, Math.ceil(promptLength / 2)));
}

/** Resolves the model for this request; bad choices are 4xx, not 5xx. */
async function selectTarget(selection: RequestSelection): Promise<Target> {
	const snapshot = await AiConfig.snapshot();
	try {
		return resolveTarget(snapshot, selection);
	} catch (err) {
		if (err instanceof ModelSelectionError)
			throw status(err.status, err.message);
		throw err;
	}
}

/** What the client asked for, echoed back so it knows what actually ran. */
function selectionOf(target: Target) {
	return { model: target.model.id, reasoningEffort: target.effort };
}

/** Model fields every run log shares. */
function logFields(target: Target) {
	return {
		model: target.model.id,
		provider: target.model.provider,
		reasoningEffort: target.effort,
	};
}

/**
 * Maps a provider failure to a response the client can act on: quota/auth
 * problems and rate limits point the user at switching models instead of
 * blaming the prompt.
 */
function providerFailure(err: unknown, target: Target) {
	const name = target.model.name;
	if (err instanceof APIError && err.status !== undefined) {
		if (err.status === 429)
			return status(
				429,
				`${name} is rate limited. Try again shortly or switch model.`,
			);
		if (err.status === 401 || err.status === 403 || err.status === 404)
			return status(
				503,
				`${name} is unavailable right now (provider quota or access). Try another model.`,
			);
		if (err.status === 400)
			return status(
				502,
				`${name} rejected the request. Try another model or reasoning level.`,
			);
		if (err.status >= 500)
			return status(
				502,
				`${name} failed on the provider side. Try again or switch model.`,
			);
	}
	return status(502, "Model output invalid — check prompt");
}

export abstract class Tools {
	static async run({
		toolId,
		input,
		userId,
		model,
		reasoningEffort,
		feature,
	}: ToolsModel["runArgs"]): Promise<ToolsModel["runResponse"]> {
		const skill = Registry.get(toolId);
		if (!skill)
			throw status(404, "Tool not found" satisfies ToolsModel["notFound"]);

		if (!check(skill.input, input)) {
			const errs = formatErrors(skill.input, input);
			throw status(422, errs);
		}

		const { frontmatter, systemPrompt } = skill;
		const target = await selectTarget({ model, reasoningEffort, feature });
		const selection = selectionOf(target);
		// Model + effort are part of the key: a cached answer from one model
		// must never be served for a request that picked another.
		const cacheKey = buildCacheKey(
			toolId,
			frontmatter.version,
			input,
			selection,
		);
		const startMs = Date.now();
		const runId = randomUUID();

		const hit = await Cache.get(cacheKey);
		if (hit !== null) {
			const latencyMs = Date.now() - startMs;
			RunModel.create({
				runId,
				toolId,
				userId,
				promptVersion: frontmatter.version,
				tier: frontmatter.tier,
				...logFields(target),
				latencyMs,
				cached: true,
				status: "ok",
			}).catch(() => {});
			return {
				runId,
				toolId,
				output: hit,
				cached: true,
				latencyMs,
				...selection,
			};
		}

		const inputObj = input as Record<string, unknown>;
		const outputKey = Object.keys(
			(skill.output as any).properties,
		)[0] as string;

		let object: unknown;
		let tokensIn = 0,
			tokensOut = 0;
		try {
			if (frontmatter.outputMode === "text") {
				const textField = inputObj.text as string | undefined;
				const chunkSize = frontmatter.chunkSize;

				if (chunkSize && textField && textField.length > chunkSize) {
					// Parallel chunked processing
					const chunks = splitIntoChunks(textField, chunkSize);
					const results = await Promise.all(
						chunks.map(async (chunk) => {
							const msg = skill.render({ ...inputObj, text: chunk });
							const r = await generateText({
								target,
								system: systemPrompt,
								prompt: msg,
								maxTokens: estimateMaxTokens(msg.length),
							});
							tokensIn += r.usage.tokensIn;
							tokensOut += r.usage.tokensOut;
							return r.text;
						}),
					);
					object = { [outputKey]: results.join("\n\n") };
				} else {
					const userMessage = skill.render(input);
					const result = await generateText({
						target,
						system: systemPrompt,
						prompt: userMessage,
						maxTokens: estimateMaxTokens(userMessage.length),
					});
					object = { [outputKey]: result.text };
					tokensIn = result.usage.tokensIn;
					tokensOut = result.usage.tokensOut;
				}
			} else {
				const userMessage = skill.render(input);
				// One retry on malformed output (bad JSON / schema mismatch):
				// JSON mode occasionally truncates or drifts, and a second sample
				// is far cheaper than failing the caller's whole batch. Provider
				// errors (429/5xx) are already retried with backoff by the SDK.
				for (let attempt = 1; ; attempt++) {
					try {
						const result = await generateObject({
							target,
							schema: skill.output,
							system: systemPrompt,
							prompt: userMessage,
							maxTokens: frontmatter.maxOutputTokens,
						});
						tokensIn += result.usage.tokensIn;
						tokensOut += result.usage.tokensOut;
						if (!check(skill.output, result.object)) {
							throw new Error("Model output does not match schema");
						}
						object = result.object;
						break;
					} catch (err) {
						const malformed =
							err instanceof SyntaxError ||
							(err instanceof Error &&
								err.message === "Model output does not match schema");
						if (!malformed || attempt >= 2) throw err;
					}
				}
			}
		} catch (err) {
			const latencyMs = Date.now() - startMs;
			RunModel.create({
				runId,
				toolId,
				userId,
				promptVersion: frontmatter.version,
				tier: frontmatter.tier,
				...logFields(target),
				latencyMs,
				cached: false,
				status: "error",
				error: String(err),
			}).catch(() => {});
			throw providerFailure(err, target);
		}

		const output = skill.refine ? skill.refine(object, input) : object;
		const latencyMs = Date.now() - startMs;

		if (frontmatter.cacheTtl > 0) {
			Cache.set(cacheKey, output, frontmatter.cacheTtl).catch(() => {});
		}

		RunModel.create({
			runId,
			toolId,
			userId,
			promptVersion: frontmatter.version,
			tier: frontmatter.tier,
			...logFields(target),
			tokensIn,
			tokensOut,
			latencyMs,
			cached: false,
			status: "ok",
		}).catch(() => {});

		return { runId, toolId, output, cached: false, latencyMs, ...selection };
	}

	static async stream({
		toolId,
		input,
		userId,
		model,
		reasoningEffort,
		feature,
	}: ToolsModel["runArgs"]): Promise<Response> {
		const skill = Registry.get(toolId);
		if (!skill)
			throw status(404, "Tool not found" satisfies ToolsModel["notFound"]);

		if (skill.frontmatter.outputMode !== "text") {
			throw status(400, "Streaming only supported for text-output tools");
		}

		if (!check(skill.input, input)) {
			const errs = formatErrors(skill.input, input);
			throw status(422, errs);
		}

		const { frontmatter, systemPrompt } = skill;
		const target = await selectTarget({ model, reasoningEffort, feature });
		const inputObj = input as Record<string, unknown>;
		const runId = randomUUID();
		const startMs = Date.now();
		const headers = {
			"Content-Type": "text/plain; charset=utf-8",
			"X-AI-Model": target.model.id,
			"X-AI-Reasoning-Effort": target.effort,
		};

		const textField = inputObj.text as string | undefined;
		// Use maxInputChars as chunk boundary for streaming (chunkSize is for parallel /run).
		const chunks =
			frontmatter.maxInputChars &&
			textField &&
			textField.length > frontmatter.maxInputChars
				? splitIntoChunks(textField, frontmatter.maxInputChars)
				: null;

		// ── Simple path (no chunking): stream the single completion ──────────────
		if (!chunks) {
			const userMessage = skill.render(input);
			// Open the provider stream before responding, so a rejected request
			// (quota, rate limit, bad params) becomes a real HTTP error instead of
			// an empty 200 body.
			let stream: Awaited<ReturnType<typeof streamText>>;
			try {
				stream = await streamText({
					target,
					system: systemPrompt,
					prompt: userMessage,
					maxTokens: estimateMaxTokens(userMessage.length),
				});
			} catch (err) {
				console.error("[Stream] open failed:", err);
				throw providerFailure(err, target);
			}
			const encoder = new TextEncoder();
			const body = new ReadableStream({
				async start(controller) {
					let tokensIn = 0,
						tokensOut = 0;
					try {
						for await (const part of stream) {
							const delta = part.choices[0]?.delta?.content;
							if (delta) controller.enqueue(encoder.encode(delta));
							if (part.usage) {
								tokensIn = part.usage.prompt_tokens;
								tokensOut = part.usage.completion_tokens;
							}
						}
					} catch (err) {
						console.error("[Stream] error:", err);
					} finally {
						try {
							controller.close();
						} catch {}
						RunModel.create({
							runId,
							toolId,
							userId,
							promptVersion: frontmatter.version,
							tier: frontmatter.tier,
							...logFields(target),
							tokensIn,
							tokensOut,
							latencyMs: Date.now() - startMs,
							cached: false,
							status: "ok",
						}).catch(() => {});
					}
				},
			});
			return new Response(body, { headers });
		}

		// ── Chunked path (text > maxInputChars): manual ReadableStream ────────────
		const encoder = new TextEncoder();
		const body = new ReadableStream({
			async start(controller) {
				let tokensIn = 0,
					tokensOut = 0;

				function safeEnqueue(data: Uint8Array): boolean {
					try {
						controller.enqueue(data);
						return true;
					} catch (e) {
						console.warn(
							"[Stream] enqueue skipped (cancelled):",
							(e as Error)?.message,
						);
						return false;
					}
				}

				try {
					for (let i = 0; i < chunks.length; i++) {
						if (i > 0 && !safeEnqueue(encoder.encode("\n\n"))) break;
						const msg = skill.render({ ...inputObj, text: chunks[i] });
						const stream = await streamText({
							target,
							system: systemPrompt,
							prompt: msg,
							maxTokens: estimateMaxTokens(msg.length),
						});
						let cancelled = false;
						for await (const part of stream) {
							const delta = part.choices[0]?.delta?.content;
							if (delta && !safeEnqueue(encoder.encode(delta))) {
								cancelled = true;
								break;
							}
							if (part.usage) {
								tokensIn += part.usage.prompt_tokens;
								tokensOut += part.usage.completion_tokens;
							}
						}
						if (cancelled) break;
					}
				} catch (err) {
					console.error("[Stream] chunked error:", err);
					safeEnqueue(
						encoder.encode(
							`\n\n[STREAM_ERROR: ${err instanceof Error ? err.message : String(err)}]`,
						),
					);
				} finally {
					try {
						controller.close();
					} catch {}
					RunModel.create({
						runId,
						toolId,
						userId,
						promptVersion: frontmatter.version,
						tier: frontmatter.tier,
						...logFields(target),
						tokensIn,
						tokensOut,
						latencyMs: Date.now() - startMs,
						cached: false,
						status: "ok",
					}).catch(() => {});
				}
			},
		});
		return new Response(body, { headers });
	}
}
