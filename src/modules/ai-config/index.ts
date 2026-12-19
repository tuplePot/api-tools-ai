import { Elysia, status, t } from "elysia";
import { AdminAuth } from "../auth/admin";
import { AiConfig, ConfigError } from "./service";

// Kept in step with REASONING_EFFORTS / PROVIDER_IDS / REASONING_STYLE_IDS
// (a mismatch fails the typecheck where the service is called).
const Effort = t.Union([
	t.Literal("none"),
	t.Literal("low"),
	t.Literal("medium"),
	t.Literal("high"),
	t.Literal("xhigh"),
]);
const Provider = t.Union([t.Literal("groq"), t.Literal("dashscope")]);
const Style = t.Union([
	t.Literal("none"),
	t.Literal("groq-effort"),
	t.Literal("groq-gpt-oss"),
	t.Literal("dashscope-thinking-off"),
]);
const Speed = t.Union([
	t.Literal("fastest"),
	t.Literal("fast"),
	t.Literal("balanced"),
	t.Literal("thorough"),
]);

const Reasoning = t.Object({
	style: Style,
	efforts: t.Array(Effort, { minItems: 1 }),
	default: Effort,
});

const text = (max: number) => t.String({ maxLength: max });

const ModelFields = {
	name: t.String({ minLength: 1, maxLength: 80 }),
	vendor: text(60),
	description: text(300),
	recommendedFor: text(200),
	strengths: t.Array(t.String({ minLength: 1, maxLength: 30 }), {
		maxItems: 6,
	}),
	speed: Speed,
	contextWindow: t.Integer({ minimum: 0, maximum: 10_000_000 }),
	maxOutputTokens: t.Integer({ minimum: 1, maximum: 1_000_000 }),
	reasoning: Reasoning,
	enabled: t.Boolean(),
};

const SelectionBody = t.Object({
	model: t.String({ minLength: 1, maxLength: 100 }),
	reasoningEffort: Effort,
});

/** Turns service validation errors into HTTP errors. */
async function handle<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (err instanceof ConfigError) throw status(err.status, err.message);
		throw err;
	}
}

/**
 * AI model management for Josh Vault → Settings → AI. Everything here was env
 * or code before: the model list, enabled flags, defaults, per-feature choices
 * and provider API keys.
 */
export const aiConfigAdmin = new Elysia({ prefix: "/v1/admin/ai" })
	.use(AdminAuth)
	.guard({ isAdmin: true }, (app) =>
		app
			.get("/config", () => handle(() => AiConfig.adminView()))

			// ── Models ───────────────────────────────────────────────────────
			.post("/models", ({ body }) => handle(() => AiConfig.addModel(body)), {
				body: t.Object({
					provider: Provider,
					providerModel: t.String({ minLength: 1, maxLength: 120 }),
					...ModelFields,
				}),
			})
			.patch(
				"/models/:id",
				({ params, body }) =>
					handle(() => AiConfig.updateModel(params.id, body)),
				{ body: t.Partial(t.Object(ModelFields)) },
			)
			.delete("/models/:id", ({ params }) =>
				handle(async () => {
					await AiConfig.deleteModel(params.id);
					return { ok: true };
				}),
			)
			.put(
				"/models/order",
				({ body }) =>
					handle(async () => {
						await AiConfig.reorder(body.ids);
						return { ok: true };
					}),
				{ body: t.Object({ ids: t.Array(t.String(), { maxItems: 200 }) }) },
			)

			// ── Default + per-feature choices ────────────────────────────────
			.put(
				"/default",
				({ body }) =>
					handle(async () => {
						await AiConfig.setDefault(body);
						return { ok: true };
					}),
				{ body: SelectionBody },
			)
			.delete("/default", () =>
				handle(async () => {
					await AiConfig.setDefault(null);
					return { ok: true };
				}),
			)
			.put(
				"/features/:feature",
				({ params, body }) =>
					handle(async () => {
						await AiConfig.setFeatureOverride(params.feature, body);
						return { ok: true };
					}),
				{ body: SelectionBody },
			)
			.delete("/features/:feature", ({ params }) =>
				handle(async () => {
					await AiConfig.setFeatureOverride(params.feature, null);
					return { ok: true };
				}),
			)

			// ── Provider keys + discovery ────────────────────────────────────
			.put(
				"/providers/:provider/key",
				({ params, body }) =>
					handle(async () => {
						await AiConfig.setProviderKey(params.provider, body.apiKey);
						return { ok: true };
					}),
				{
					params: t.Object({ provider: Provider }),
					body: t.Object({
						apiKey: t.String({ minLength: 8, maxLength: 500 }),
					}),
				},
			)
			.delete(
				"/providers/:provider/key",
				({ params }) =>
					handle(async () => {
						await AiConfig.removeProviderKey(params.provider);
						return { ok: true };
					}),
				{ params: t.Object({ provider: Provider }) },
			)
			.get(
				"/providers/:provider/models",
				({ params }) => handle(() => AiConfig.discover(params.provider)),
				{ params: t.Object({ provider: Provider }) },
			)
			.post("/test", ({ body }) => handle(() => AiConfig.test(body)), {
				body: t.Object({
					provider: Provider,
					providerModel: t.String({ minLength: 1, maxLength: 120 }),
					style: Style,
					reasoningEffort: Effort,
				}),
			}),
	);
