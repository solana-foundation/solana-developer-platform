/**
 * The options a search leaves, and the caller's own for text typed whole, such as a pasted address,
 * when none of them already carries it. The combobox and the Filter menu both list by it.
 *
 * @param options - Every option, in list order.
 * @param query - The search as typed. Blank leaves every option.
 * @param searchText - What an option is found by, shown or not.
 * @param queryOption - Makes an option of the trimmed search, or null where it can't.
 * @returns The options to list, in order.
 */
export function searchOptions<Option extends { value: string }>(
  options: readonly Option[],
  query: string,
  searchText: (option: Option) => string,
  queryOption: ((text: string) => Option | null) | undefined
): readonly Option[] {
  const text = query.trim();
  if (text === "") return options;
  const needle = text.toLowerCase();
  const matches = options.filter((option) => searchText(option).toLowerCase().includes(needle));
  const typed = queryOption?.(text) ?? null;
  return typed === null || matches.some(({ value }) => value === typed.value)
    ? matches
    : [...matches, typed];
}
