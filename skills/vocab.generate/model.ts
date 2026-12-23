import { t } from "elysia";

/** Max items per request — keeps one completion well inside the token budget. */
export const MAX_ITEMS = 10;

export const input = t.Object({
	items: t.Array(
		t.Object({
			term: t.String({ minLength: 1, maxLength: 120 }),
			/** Sentence the word was found in — disambiguates the meaning. */
			context: t.Optional(t.String({ maxLength: 600 })),
		}),
		{ minItems: 1, maxItems: MAX_ITEMS },
	),
});

const nullableString = t.Optional(t.Nullable(t.String()));
const stringList = t.Optional(t.Nullable(t.Array(t.String())));

/**
 * What the model is asked to return. Every field except `term` is optional /
 * nullable so one sloppy field doesn't fail the whole batch at the schema
 * check — `refine` does the strict, per-entry validation instead.
 */
export const output = t.Object({
	entries: t.Array(
		t.Object({
			term: t.String(),
			lemma: nullableString,
			partOfSpeech: nullableString,
			definition: nullableString,
			/** The definition in Indonesian. */
			definitionTranslation: nullableString,
			translation: nullableString,
			pronunciation: nullableString,
			examples: t.Optional(
				t.Nullable(
					t.Array(
						t.Object({
							sentence: t.String(),
							translation: nullableString,
						}),
					),
				),
			),
			synonyms: stringList,
			antonyms: stringList,
			cefr: nullableString,
			usageNote: nullableString,
			collocations: stringList,
		}),
	),
});
