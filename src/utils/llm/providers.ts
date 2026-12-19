import { createHash } from "node:crypto";
import OpenAI from "openai";

/**
 * OpenAI-compatible providers the server knows how to talk to. API keys are
 * managed from Josh Vault (stored encrypted); the env vars below are only a
 * fallback so a fresh deploy works before a key is saved.
 */
export const PROVIDER_IDS = ["groq", "dashscope"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

interface ProviderDef {
	id: ProviderId;
	name: string;
	baseURL: () => string;
	envKey: string;
	/** Where to create a key — shown in the UI. */
	consoleUrl: string;
}

export const PROVIDERS: Record<ProviderId, ProviderDef> = {
	groq: {
		id: "groq",
		name: "Groq",
		baseURL: () =>
			process.env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1",
		envKey: "GROQ_API_KEY",
		consoleUrl: "https://console.groq.com/keys",
	},
	dashscope: {
		id: "dashscope",
		name: "Alibaba DashScope",
		baseURL: () =>
			process.env.DASHSCOPE_BASE_URL ??
			"https://dashscope.aliyuncs.com/compatible-mode/v1",
		envKey: "DASHSCOPE_API_KEY",
		consoleUrl: "https://dashscope.console.aliyun.com/apiKey",
	},
};

export function isProviderId(v: unknown): v is ProviderId {
	return (PROVIDER_IDS as readonly unknown[]).includes(v);
}

export function envKeyFor(id: ProviderId): string | undefined {
	return process.env[PROVIDERS[id].envKey] || undefined;
}

const clients = new Map<string, OpenAI>();

/** One client per provider + key (a replaced key gets a fresh client). */
export function clientFor(id: ProviderId, apiKey: string): OpenAI {
	const cacheKey = `${id}:${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}`;
	let client = clients.get(cacheKey);
	if (!client) {
		client = new OpenAI({ apiKey, baseURL: PROVIDERS[id].baseURL() });
		clients.set(cacheKey, client);
	}
	return client;
}

/** Raw entry from a provider's OpenAI-compatible `GET /models`. */
export interface ProviderModelEntry {
	id: string;
	name?: string;
	context_window?: number;
	max_completion_tokens?: number;
	owned_by?: string;
	active?: boolean;
	input_modalities?: string[];
	output_modalities?: string[];
	supported_features?: string[];
}

/** Lists the provider's models with the given key (throws on a bad key). */
export async function listProviderModels(
	id: ProviderId,
	apiKey: string,
): Promise<ProviderModelEntry[]> {
	const res = await fetch(`${PROVIDERS[id].baseURL()}/models`, {
		headers: { Authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(15_000),
	});
	if (!res.ok) {
		const err = new Error(`${PROVIDERS[id].name} returned ${res.status}`);
		(err as Error & { status: number }).status = res.status;
		throw err;
	}
	const body = (await res.json()) as { data?: ProviderModelEntry[] };
	return Array.isArray(body.data) ? body.data : [];
}
