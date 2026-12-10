/**
 * The deposit review's consent line names the organization's country inside an English sentence
 * ("confirms it is based in the United States"). Country names come from the shared catalogue
 * (`@sdp/types/countries`), which writes them bare, so the sentence adds the article English
 * gives a plural name, a union or a group of islands. Translations land separately and bring
 * their own rule.
 */

const TAKES_THE =
  /^(United |U\.S\. |Isle of )|( Islands| Republic| Territory| Territories)$|^(Bahamas|Caribbean Netherlands|Comoros|Gambia|Maldives|Netherlands|Philippines|Seychelles)$/;

/**
 * A country's catalogue name as it reads after "based in".
 *
 * @param name - The catalogue name, such as "United States" or "France".
 * @returns The name with "the" where English needs it: "the United States", "France".
 */
export function countryInSentence(name: string): string {
  return TAKES_THE.test(name) ? `the ${name}` : name;
}
