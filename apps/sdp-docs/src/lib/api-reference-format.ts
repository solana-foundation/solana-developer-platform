/**
 * The marks an operation page's Markdown is written with (scripts/lib/api-reference-page.ts) and
 * that the page reads back to lay its fields out (`layoutOperationFields` in
 * `src/lib/api-reference-fields.ts`). One copy, so the two cannot drift.
 */

/** What separates a field's facts: `**\`id\`** · \`string\` · required · min length 1`. */
export const FACT_SEPARATOR = " · ";

/** What separates the values in one fact: `one of \`round\`, \`square\``. */
export const VALUE_SEPARATOR = ", ";

/** The fact that marks a required field. */
export const REQUIRED_FACT = "required";

/** The heading over an operation's statuses. */
export const RESPONSES_HEADING = "Responses";

/** The line before a value's variants. */
export const VARIANT_LEADS = { oneOf: "One of:", anyOf: "Any of:" } as const;

/** What a status says when an earlier status already lists its fields: `Same fields as \`400\`.` */
export const SAME_FIELDS_LEAD = "Same fields as ";
