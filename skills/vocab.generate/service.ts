import type { input, output } from "./model";

type Input = typeof input.static;
type Output = typeof output.static;
type RawEntry = Output["entries"][number];

const CEFR_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2"] as const;
export type CefrLevel = (typeof CEFR_LEVELS)[number];

const MAX_LIST = 4;
const MAX_EXAMPLES = 3;

export interface VocabCard {
	term: string;
	lemma: string | null;
	partOfSpeech: string | null;
	definition: string;
	/** The definition in Indonesian. */
	definitionTranslation: string | null;
	translation: string | null;
	pronunciation: string | null;
	examples: { sentence: string; translation: string | null }[];
	synonyms: string[];
	antonyms: string[];
	cefr: CefrLevel | null;
	usageNote: string | null;
	collocations: string[];
}

export interface VocabFailure {
	term: string;
	reason: string;
}

export interface RefinedOutput {
	entries: VocabCard[];
	failed: VocabFailure[];
}

/** Case/whitespace-insensitive key used to match model entries to input items. */
export function termKey(term: string): string {
	return term.trim().replace(/\s+/g, " ").toLowerCase();
}

export function render(data: Input): string {
	const lines = data.items.map((item, i) => {
		const ctx = item.context?.trim();
		return ctx
			? `${i + 1}. ${item.term.trim()}\n   Context: "${ctx}"`
			: `${i + 1}. ${item.term.trim()}`;
	});
	return `Vocabulary items (${data.items.length}):\n${lines.join("\n")}`;
}

/** Trim, drop stray markdown, and turn empty strings into null. */
function clean(value: string | null | undefined, max = 600): string | null {
	if (typeof value !== "string") return null;
	const v = value
		.replace(/\*\*|__|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!v || /^(n\/a|none|null|-)$/i.test(v)) return null;
	return v.slice(0, max);
}

function cleanList(
	values: string[] | null | undefined,
	exclude: string,
): string[] {
	if (!Array.isArray(values)) return [];
	const seen = new Set<string>([termKey(exclude)]);
	const out: string[] = [];
	for (const raw of values) {
		const v = clean(raw, 120);
		if (!v) continue;
		const k = termKey(v);
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(v);
		if (out.length >= MAX_LIST) break;
	}
	return out;
}

function cleanIpa(value: string | null | undefined): string | null {
	const v = clean(value, 120);
	if (!v) return null;
	if (/^[/[].*[/\]]$/.test(v)) return v;
	return `/${v.replace(/^\/+|\/+$/g, "")}/`;
}

function cleanCefr(value: string | null | undefined): CefrLevel | null {
	const v = clean(value, 4)?.toUpperCase();
	return CEFR_LEVELS.find((level) => level === v) ?? null;
}

function toCard(term: string, raw: RawEntry): VocabCard | null {
	const definition = clean(raw.definition, 400);
	if (!definition) return null;
	const examples = (raw.examples ?? [])
		.map((ex) => ({
			sentence: clean(ex?.sentence, 300),
			translation: clean(ex?.translation, 300),
		}))
		.filter(
			(ex): ex is { sentence: string; translation: string | null } =>
				ex.sentence !== null,
		)
		.slice(0, MAX_EXAMPLES);

	return {
		term,
		lemma: clean(raw.lemma, 120),
		partOfSpeech: clean(raw.partOfSpeech, 40)?.toLowerCase() ?? null,
		definition,
		definitionTranslation: clean(raw.definitionTranslation, 400),
		translation: clean(raw.translation, 200),
		pronunciation: cleanIpa(raw.pronunciation),
		examples,
		synonyms: cleanList(raw.synonyms, term),
		antonyms: cleanList(raw.antonyms, term),
		cefr: cleanCefr(raw.cefr),
		usageNote: clean(raw.usageNote, 400),
		collocations: cleanList(raw.collocations, term),
	};
}

/**
 * Pairs every input item with the model's entry for it, validates each entry
 * independently, and reports the ones that can't be used as `failed` — so one
 * bad word never sinks the rest of the batch. The `term` always comes back
 * exactly as the user typed it.
 */
export function refine(raw: Output, data: Input): RefinedOutput {
	const byKey = new Map<string, RawEntry>();
	for (const entry of raw.entries) {
		const k = termKey(entry.term ?? "");
		if (k && !byKey.has(k)) byKey.set(k, entry);
	}
	// Positional fallback only when the model returned exactly one entry per
	// item — it sometimes "fixes" a term's spelling or adds "(something)".
	const positional = raw.entries.length === data.items.length;

	const entries: VocabCard[] = [];
	const failed: VocabFailure[] = [];

	data.items.forEach((item, i) => {
		const term = item.term.trim();
		const match =
			byKey.get(termKey(term)) ?? (positional ? raw.entries[i] : undefined);
		if (!match) {
			failed.push({ term, reason: "No result returned for this word" });
			return;
		}
		const card = toCard(term, match);
		if (!card) {
			failed.push({
				term,
				reason: "Could not generate a reliable definition",
			});
			return;
		}
		entries.push(card);
	});

	return { entries, failed };
}
