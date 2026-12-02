/** Small helpers for the sentences of warnings and error messages. */

/** The items as an English list: "A", "A and B", "A, B and C"; with another `conjunction`, "A, B or C". Empty for no item. */
export function joinList(items: string[], conjunction = "and"): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${conjunction} ${items.at(-1)}`;
}

/** A count as warnings and errors write it, with the thousands separated whatever the locale: "1,065,791". */
export const formatCount = (count: number): string => count.toLocaleString("en-US");

/** The text in double quotes, as a warning names a term. */
export const quote = (text: string): string => `"${text}"`;
