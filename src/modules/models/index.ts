import { Elysia, t } from "elysia";
import { publicCatalog } from "../../utils/llm";
import { AiConfig } from "../ai-config/service";

const effortId = t.Union([
	t.Literal("none"),
	t.Literal("low"),
	t.Literal("medium"),
	t.Literal("high"),
	t.Literal("xhigh"),
]);

const Selection = t.Object({ model: t.String(), reasoningEffort: effortId });

const ModelsModel = {
	catalog: t.Object({
		/** The effective default (always usable), or null with no models. */
		default: t.Nullable(Selection),
		/** As saved — differs from `default` when the saved one no longer applies. */
		configuredDefault: t.Nullable(Selection),
		/** Saved per-feature choices (may reference models no longer offered). */
		featureOverrides: t.Record(t.String(), Selection),
		/** Deprecated: both tiers share `default`. */
		defaults: t.Object({
			fast: t.Nullable(t.String()),
			smart: t.Nullable(t.String()),
		}),
		/** Labels/descriptions for every effort level any model may support. */
		reasoningEfforts: t.Array(
			t.Object({ id: effortId, label: t.String(), description: t.String() }),
		),
		/** Enabled models whose provider has a key, in display order. */
		models: t.Array(
			t.Object({
				id: t.String(),
				name: t.String(),
				provider: t.String(),
				providerName: t.String(),
				vendor: t.String(),
				description: t.String(),
				recommendedFor: t.String(),
				strengths: t.Array(t.String()),
				speed: t.Union([
					t.Literal("fastest"),
					t.Literal("fast"),
					t.Literal("balanced"),
					t.Literal("thorough"),
				]),
				contextWindow: t.Number(),
				maxOutputTokens: t.Number(),
				reasoning: t.Object({
					efforts: t.Array(effortId),
					default: effortId,
				}),
			}),
		),
	}),
} as const;

/**
 * The model catalog clients render their pickers from — like `/v1/tools`, the
 * client never hardcodes the list. Public (no secrets: just ids and labels).
 * Managed from Josh Vault → Settings → AI (see `/v1/admin/ai`).
 */
export const models = new Elysia({ prefix: "/v1/models" }).get(
	"/",
	async () => publicCatalog(await AiConfig.snapshot()),
	{ response: ModelsModel.catalog },
);
