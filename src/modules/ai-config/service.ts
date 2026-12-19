import mongoose from "mongoose";
import {
	type AiConfigSnapshot,
	effectiveDefault,
	isModelAvailable,
	type ModelDef,
	outputBudget,
	reasoningConfigError,
	reasoningParams,
	type Selection,
} from "../../utils/llm/models";
import {
	clientFor,
	envKeyFor,
	listProviderModels,
	PROVIDER_IDS,
	PROVIDERS,
	type ProviderId,
	type ProviderModelEntry,
} from "../../utils/llm/providers";
import {
	REASONING_EFFORT_INFO,
	REASONING_EFFORTS,
	REASONING_STYLES,
	type ReasoningEffort,
	type ReasoningStyleId,
	sortEfforts,
} from "../../utils/llm/reasoning";
import { canEncrypt, decryptSecret, encryptSecret } from "./crypto";
import {
	type ConfigStore,
	MemoryStore,
	MongoStore,
	type StoredConfig,
} from "./store";

export class ConfigError extends Error {
	constructor(
		readonly status: 400 | 404 | 409 | 502 | 503,
		message: string,
	) {
		super(message);
		this.name = "ConfigError";
	}
}

/**
 * Config is read on every AI request, so snapshots are cached per instance.
 * Writes on this instance invalidate immediately; other instances (serverless)
 * pick changes up within the TTL.
 */
const SNAPSHOT_TTL_MS = 30_000;

const FEATURE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

let store: ConfigStore | null = null;
let cached: { at: number; snapshot: AiConfigSnapshot } | null = null;

function currentStore(): ConfigStore {
	if (store) return store;
	const useMongo =
		process.env.AI_CONFIG_STORE !== "memory" &&
		mongoose.connection.readyState === 1;
	if (!useMongo)
		console.warn(
			"[AiConfig] no database — using in-memory config (changes are lost on restart)",
		);
	store = useMongo ? new MongoStore() : new MemoryStore();
	return store;
}

function keysFrom(stored: StoredConfig): AiConfigSnapshot["providerKeys"] {
	const keys: AiConfigSnapshot["providerKeys"] = {};
	for (const id of PROVIDER_IDS) {
		const saved = stored.providerKeys[id];
		const key = (saved && decryptSecret(saved.enc)) || envKeyFor(id);
		if (key) keys[id] = key;
	}
	return keys;
}

function toSnapshot(stored: StoredConfig): AiConfigSnapshot {
	return {
		models: stored.models,
		providerKeys: keysFrom(stored),
		defaultSelection: stored.defaultSelection,
		featureOverrides: stored.featureOverrides,
	};
}

function slugFor(providerModel: string): string {
	const base = providerModel.split("/").pop() ?? providerModel;
	return (
		base
			.toLowerCase()
			.replace(/[^a-z0-9.]+/g, "-")
			.replace(/^-+|-+$/g, "") || "model"
	);
}

function prettyName(providerModel: string): string {
	return (providerModel.split("/").pop() ?? providerModel)
		.split(/[-_]/)
		.map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
		.join(" ");
}

/** Chat-capable entries only: drop speech, TTS, guard and embedding models. */
function isChatModel(e: ProviderModelEntry): boolean {
	if (e.active === false) return false;
	if (/whisper|guard|orpheus|tts|embed|playai/i.test(e.id)) return false;
	if (e.output_modalities && !e.output_modalities.includes("text"))
		return false;
	return true;
}

function suggestReasoning(
	provider: ProviderId,
	e: ProviderModelEntry,
): ModelDef["reasoning"] {
	if (provider === "dashscope")
		return {
			style: "dashscope-thinking-off",
			efforts: ["none"],
			default: "none",
		};
	if (/gpt-oss/i.test(e.id))
		return {
			style: "groq-gpt-oss",
			efforts: ["low", "medium", "high"],
			default: "low",
		};
	if (e.supported_features?.includes("reasoning"))
		return {
			style: "groq-effort",
			efforts: ["none", "low", "medium", "high"],
			default: "none",
		};
	return { style: "none", efforts: ["none"], default: "none" };
}

export type ModelInput = Omit<ModelDef, "id">;
export type ModelPatch = Partial<
	Omit<ModelDef, "id" | "provider" | "providerModel">
>;

function normalizeReasoning(r: ModelDef["reasoning"]): ModelDef["reasoning"] {
	const efforts = sortEfforts(r.efforts);
	const error = reasoningConfigError({ ...r, efforts });
	if (error) throw new ConfigError(400, error);
	return { style: r.style, efforts, default: r.default };
}

export abstract class AiConfig {
	/** Swap the store (tests). Clears the cache. */
	static useStore(next: ConfigStore | null) {
		store = next;
		cached = null;
	}

	static invalidate() {
		cached = null;
	}

	/** The config every AI request resolves against. */
	static async snapshot(): Promise<AiConfigSnapshot> {
		if (cached && Date.now() - cached.at < SNAPSHOT_TTL_MS)
			return cached.snapshot;
		const snapshot = toSnapshot(await currentStore().load());
		cached = { at: Date.now(), snapshot };
		return snapshot;
	}

	private static async update(
		fn: (current: StoredConfig) => Partial<StoredConfig>,
	) {
		const s = currentStore();
		const patch = fn(await s.load());
		await s.save(patch);
		cached = null;
	}

	// ── Admin view ─────────────────────────────────────────────────────────────

	static async adminView() {
		const s = currentStore();
		const stored = await s.load();
		const snapshot = toSnapshot(stored);
		const def = effectiveDefault(snapshot);
		return {
			storage: s.kind,
			canStoreKeys: canEncrypt(),
			providers: PROVIDER_IDS.map((id) => {
				const saved = stored.providerKeys[id];
				const storedUsable = saved ? decryptSecret(saved.enc) !== null : false;
				const env = envKeyFor(id);
				return {
					id,
					name: PROVIDERS[id].name,
					consoleUrl: PROVIDERS[id].consoleUrl,
					keySource: storedUsable ? "stored" : env ? "env" : null,
					keyLast4: storedUsable ? saved?.last4 : env ? env.slice(-4) : null,
					keyUpdatedAt: storedUsable ? saved?.updatedAt : null,
					/** A stored key exists but can't be decrypted (secret changed). */
					keyUnreadable: Boolean(saved) && !storedUsable,
					modelCount: stored.models.filter((m) => m.provider === id).length,
				};
			}),
			models: stored.models.map((m) => ({
				...m,
				providerName: PROVIDERS[m.provider].name,
				available: isModelAvailable(snapshot, m),
				hasKey: Boolean(snapshot.providerKeys[m.provider]),
			})),
			defaultSelection: stored.defaultSelection,
			effectiveDefault: def
				? { model: def.model.id, reasoningEffort: def.effort }
				: null,
			featureOverrides: stored.featureOverrides,
			reasoningStyles: Object.values(REASONING_STYLES).map((st) => ({
				id: st.id,
				label: st.label,
				description: st.description,
				supportedEfforts: st.supportedEfforts,
			})),
			reasoningEfforts: REASONING_EFFORTS.map((id) => ({
				id,
				...REASONING_EFFORT_INFO[id],
			})),
		};
	}

	// ── Models ─────────────────────────────────────────────────────────────────

	static async addModel(input: ModelInput): Promise<ModelDef> {
		const reasoning = normalizeReasoning(input.reasoning);
		let created: ModelDef | null = null;
		await AiConfig.update((cur) => {
			if (
				cur.models.some(
					(m) =>
						m.provider === input.provider &&
						m.providerModel === input.providerModel,
				)
			)
				throw new ConfigError(
					409,
					`${input.providerModel} is already in the catalog`,
				);
			const taken = new Set(cur.models.map((m) => m.id));
			let id = slugFor(input.providerModel);
			if (taken.has(id)) id = `${input.provider}-${id}`;
			for (let n = 2; taken.has(id); n++)
				id = `${slugFor(input.providerModel)}-${n}`;
			created = { ...input, id, reasoning };
			return { models: [...cur.models, created] };
		});
		return created as unknown as ModelDef;
	}

	static async updateModel(id: string, patch: ModelPatch): Promise<ModelDef> {
		let updated: ModelDef | null = null;
		await AiConfig.update((cur) => {
			const existing = cur.models.find((m) => m.id === id);
			if (!existing) throw new ConfigError(404, `Unknown model: ${id}`);
			const next: ModelDef = {
				...existing,
				...patch,
				reasoning: patch.reasoning
					? normalizeReasoning(patch.reasoning)
					: existing.reasoning,
			};
			updated = next;
			return { models: cur.models.map((m) => (m.id === id ? next : m)) };
		});
		return updated as unknown as ModelDef;
	}

	/** Deleting also clears saved choices that pointed at the model. */
	static async deleteModel(id: string) {
		await AiConfig.update((cur) => {
			if (!cur.models.some((m) => m.id === id))
				throw new ConfigError(404, `Unknown model: ${id}`);
			const featureOverrides = Object.fromEntries(
				Object.entries(cur.featureOverrides).filter(([, s]) => s.model !== id),
			);
			return {
				models: cur.models.filter((m) => m.id !== id),
				defaultSelection:
					cur.defaultSelection?.model === id ? null : cur.defaultSelection,
				featureOverrides,
			};
		});
	}

	static async reorder(ids: string[]) {
		await AiConfig.update((cur) => {
			const byId = new Map(cur.models.map((m) => [m.id, m]));
			if (ids.length !== cur.models.length || ids.some((id) => !byId.has(id)))
				throw new ConfigError(400, "Order must list every model exactly once");
			if (new Set(ids).size !== ids.length)
				throw new ConfigError(400, "Order must list every model exactly once");
			return { models: ids.map((id) => byId.get(id) as ModelDef) };
		});
	}

	// ── Selections ─────────────────────────────────────────────────────────────

	private static validateSelection(cur: StoredConfig, sel: Selection) {
		const model = cur.models.find((m) => m.id === sel.model);
		if (!model) throw new ConfigError(400, `Unknown model: ${sel.model}`);
		if (!model.reasoning.efforts.includes(sel.reasoningEffort))
			throw new ConfigError(
				400,
				`${model.name} does not offer reasoning "${sel.reasoningEffort}". Offered: ${model.reasoning.efforts.join(", ")}`,
			);
	}

	static async setDefault(sel: Selection | null) {
		await AiConfig.update((cur) => {
			if (sel) AiConfig.validateSelection(cur, sel);
			return { defaultSelection: sel };
		});
	}

	static async setFeatureOverride(feature: string, sel: Selection | null) {
		if (!FEATURE_ID.test(feature))
			throw new ConfigError(400, `Invalid feature id: ${feature}`);
		await AiConfig.update((cur) => {
			if (sel) AiConfig.validateSelection(cur, sel);
			const { [feature]: _old, ...rest } = cur.featureOverrides;
			return { featureOverrides: sel ? { ...rest, [feature]: sel } : rest };
		});
	}

	// ── Provider keys ──────────────────────────────────────────────────────────

	/** Verifies the key against the provider before storing it (encrypted). */
	static async setProviderKey(provider: ProviderId, apiKey: string) {
		if (!canEncrypt())
			throw new ConfigError(
				503,
				"Storing API keys needs AI_CONFIG_SECRET (16+ characters) on the AI Tools API server.",
			);
		const key = apiKey.trim();
		try {
			await listProviderModels(provider, key);
		} catch (err) {
			const status = (err as { status?: number }).status;
			if (status === 401 || status === 403)
				throw new ConfigError(
					400,
					`${PROVIDERS[provider].name} rejected this API key.`,
				);
			throw new ConfigError(
				502,
				`Couldn't reach ${PROVIDERS[provider].name} to verify the key. Try again.`,
			);
		}
		await AiConfig.update((cur) => ({
			providerKeys: {
				...cur.providerKeys,
				[provider]: {
					enc: encryptSecret(key),
					last4: key.slice(-4),
					updatedAt: new Date().toISOString(),
				},
			},
		}));
	}

	static async removeProviderKey(provider: ProviderId) {
		await AiConfig.update((cur) => {
			const { [provider]: _removed, ...rest } = cur.providerKeys;
			return { providerKeys: rest };
		});
	}

	// ── Discovery & testing ────────────────────────────────────────────────────

	/** The provider's live model list, with suggested settings for adding one. */
	static async discover(provider: ProviderId) {
		const snapshot = await AiConfig.snapshot();
		const key = snapshot.providerKeys[provider];
		if (!key)
			throw new ConfigError(
				400,
				`Add a ${PROVIDERS[provider].name} API key first.`,
			);
		let entries: ProviderModelEntry[];
		try {
			entries = await listProviderModels(provider, key);
		} catch (err) {
			const status = (err as { status?: number }).status;
			throw new ConfigError(
				502,
				status === 401 || status === 403
					? `${PROVIDERS[provider].name} rejected the saved API key.`
					: `Couldn't load models from ${PROVIDERS[provider].name}.`,
			);
		}
		return entries
			.filter(isChatModel)
			.map((e) => ({
				providerModel: e.id,
				name: e.name && e.name !== e.id ? e.name : prettyName(e.id),
				vendor: e.owned_by ?? "",
				contextWindow: e.context_window ?? 8192,
				maxOutputTokens: e.max_completion_tokens ?? 4096,
				reasoning: suggestReasoning(provider, e),
				alreadyAdded: snapshot.models.some(
					(m) => m.provider === provider && m.providerModel === e.id,
				),
			}))
			.sort((a, b) => a.providerModel.localeCompare(b.providerModel));
	}

	/**
	 * One tiny live call with the given settings, so a model (or a level) is
	 * proven to work before users get it. Never throws for provider failures.
	 */
	static async test(input: {
		provider: ProviderId;
		providerModel: string;
		style: ReasoningStyleId;
		reasoningEffort: ReasoningEffort;
	}) {
		const snapshot = await AiConfig.snapshot();
		const key = snapshot.providerKeys[input.provider];
		if (!key)
			return {
				ok: false as const,
				latencyMs: 0,
				message: `No ${PROVIDERS[input.provider].name} API key configured.`,
			};
		const model: ModelDef = {
			id: "test",
			name: input.providerModel,
			provider: input.provider,
			providerModel: input.providerModel,
			vendor: "",
			description: "",
			recommendedFor: "",
			strengths: [],
			speed: "balanced",
			contextWindow: 0,
			maxOutputTokens: 65536,
			reasoning: {
				style: input.style,
				efforts: [input.reasoningEffort],
				default: input.reasoningEffort,
			},
			enabled: true,
		};
		const target = { model, effort: input.reasoningEffort };
		const started = Date.now();
		try {
			const res = await clientFor(input.provider, key).chat.completions.create(
				{
					model: input.providerModel,
					messages: [{ role: "user", content: "Reply with just: OK" }],
					max_tokens: outputBudget(target, 16),
					...reasoningParams(target),
				} as Parameters<
					ReturnType<typeof clientFor>["chat"]["completions"]["create"]
				>[0] & { stream?: false },
				{ maxRetries: 0, timeout: 30_000 },
			);
			const reply =
				"choices" in res ? (res.choices[0]?.message?.content ?? "") : "";
			if (!reply.trim())
				return {
					ok: false as const,
					latencyMs: Date.now() - started,
					message:
						"The model answered with empty content (reasoning may be using the whole budget).",
				};
			return {
				ok: true as const,
				latencyMs: Date.now() - started,
				reply: reply.trim().slice(0, 80),
			};
		} catch (err) {
			const e = err as { status?: number; message?: string };
			return {
				ok: false as const,
				latencyMs: Date.now() - started,
				message:
					e.status === 429
						? "Rate limited or out of quota on the provider."
						: e.status === 401 || e.status === 403
							? "The provider rejected the API key or quota is exhausted."
							: (e.message ?? "Request failed").slice(0, 200),
			};
		}
	}
}
