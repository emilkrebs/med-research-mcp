import { errors } from "../errors.js";
import type { FulltextOutput } from "../types.js";

/**
 * The part of a full text from `offset`, at most `maxChars` long. When the text goes on, the part
 * ends after the last paragraph break, line break or space in its final fifth, if there is one, so
 * that it doesn't stop mid-word, and never between the two halves of a surrogate pair; `nextOffset`
 * is where the next part starts. Parts join up to the whole text. Throws INVALID_INPUT for an offset
 * past the end.
 */
export function part(
  text: string,
  offset: number,
  maxChars: number,
): Pick<FulltextOutput, "fulltext" | "truncated" | "totalChars" | "nextOffset"> {
  if (offset > 0 && offset >= text.length) {
    throw errors.invalidInput(`offset ${offset} is past the end of the text, which has ${text.length} characters.`);
  }
  const end = offset + maxChars;
  const rest = { fulltext: text.slice(offset), truncated: false, totalChars: text.length };
  if (end >= text.length) return rest;
  const floor = end - Math.floor(maxChars / 5);
  let cut = end;
  for (const breakAt of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(breakAt, end - breakAt.length);
    if (at >= floor && at > offset) {
      cut = at + breakAt.length;
      break;
    }
  }
  // A character outside the BMP (𝛼, an emoji) is two code units: keep them in one part.
  if (isHighSurrogate(text.charCodeAt(cut - 1))) cut += cut - 1 > offset ? -1 : 1;
  if (cut >= text.length) return rest;
  return { fulltext: text.slice(offset, cut), truncated: true, totalChars: text.length, nextOffset: cut };
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
