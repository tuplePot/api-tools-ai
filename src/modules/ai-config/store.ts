import mongoose from "mongoose";
import {
	type ModelDef,
	SEED_MODELS,
	type Selection,
} from "../../utils/llm/models";
import type { ProviderId } from "../../utils/llm/providers";

/** A stored provider key: encrypted, plus the last 4 chars for display. */
export interface StoredKey {
	enc: string;
	last4: string;
	updatedAt: string;
}

/** The whole AI config. Small, so it lives in one document (atomic, one read). */
export interface StoredConfig {
	models: ModelDef[];
	providerKeys: Partial<Record<ProviderId, StoredKey>>;
	defaultSelection: Selection | null;
	featureOverrides: Record<string, Selection>;
}

export interface ConfigStore {
	readonly kind: "mongo" | "memory";
	load(): Promise<StoredConfig>;
	/** Shallow-merges top-level fields. */
	save(patch: Partial<StoredConfig>): Promise<void>;
}

function seed(): StoredConfig {
	return {
		models: structuredClone(SEED_MODELS),
		providerKeys: {},
		defaultSelection: null,
		featureOverrides: {},
	};
}

/** For tests and local runs without a database. Lost on restart. */
export class MemoryStore implements ConfigStore {
	readonly kind = "memory" as const;
	private data: StoredConfig;
	constructor(initial?: Partial<StoredConfig>) {
		this.data = { ...seed(), ...structuredClone(initial ?? {}) };
	}
	async load() {
		return structuredClone(this.data);
	}
	async save(patch: Partial<StoredConfig>) {
		this.data = { ...this.data, ...structuredClone(patch) };
	}
}

const COLLECTION = "ai_config";
const DOC_ID = "default";

interface ConfigDoc extends StoredConfig {
	_id: string;
}

/** One document in the `ai_config` collection, seeded on first read. */
export class MongoStore implements ConfigStore {
	readonly kind = "mongo" as const;

	private collection() {
		const db = mongoose.connection.db;
		if (!db) throw new Error("MongoDB is not connected");
		return db.collection<ConfigDoc>(COLLECTION);
	}

	async load(): Promise<StoredConfig> {
		const col = this.collection();
		// Upsert-with-$setOnInsert seeds exactly once, even under concurrent boots.
		await col.updateOne(
			{ _id: DOC_ID },
			{ $setOnInsert: seed() },
			{ upsert: true },
		);
		const doc = await col.findOne({ _id: DOC_ID });
		const { _id, ...config } = doc ?? { _id: DOC_ID, ...seed() };
		return { ...seed(), ...config };
	}

	async save(patch: Partial<StoredConfig>) {
		await this.collection().updateOne(
			{ _id: DOC_ID },
			{ $set: patch },
			{ upsert: true },
		);
	}
}
