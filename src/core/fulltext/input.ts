/** Reading and checking what a caller passed to `fetchFulltext`. */

import { errors } from "../errors.js";
import { canonicalPmid, normalizeDoi } from "../ids.js";
import type { FulltextInput } from "../types.js";
import { type ArticleId, classifyId } from "./article-id.js";

const DEFAULT_MAX_CHARS = 50_000;

/** $MED_RESEARCH_FULLTEXT_MAX_CHARS, a whole number of characters, 1 or more; undefined for anything else. */
function envMaxChars(): number | undefined {
  const raw = process.env.MED_RESEARCH_FULLTEXT_MAX_CHARS?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/** A call's input, checked. */
interface CheckedInput {
  ids: ArticleId;
  /** The DOI given, as a bare DOI; undefined when none was given or what was given isn't one. */
  inputDoi: string | undefined;
  /** The DOI as it was given, trimmed, for naming it in an error; undefined when none was given. */
  givenDoi: string | undefined;
  /** Where in the text to read from. */
  offset: number;
  /** The most characters to return: what the caller asked for, up to the limit. */
  maxChars: number;
}

/**
 * Reads the input and throws INVALID_INPUT, or NO_DOI for an id that can't be resolved without a DOI, for what can't be
 * served. `maxCharsLimit` is `FulltextDeps.maxChars`, the ceiling for the caller's `maxChars`.
 */
export function checkInput(input: FulltextInput, maxCharsLimit: number | undefined): CheckedInput {
  // A PMID is its digits: "PMID:9500320" and Europe PMC's "MED:9500320" (also "00009500320") are read as 9500320, as
  // literature_fetch reads them, and the result's id is the PMID. MED:… was looked up as an id of another Europe PMC
  // source and came back NOT_FOUND.
  const ids = classifyId(canonicalPmid(String(input.id ?? "").trim()));
  const inputDoi = normalizeDoi(input.doi);
  const givenDoi = input.doi?.trim();
  // A numeric PMID, an id Europe PMC's full-text API takes, a ChinaRxiv id, another id Europe PMC may hold
  // a record of, or a supplied DOI is enough to proceed. Any other id can arrive with a DOI, and DOI-based
  // resolution is database-agnostic. Without one there's nothing to resolve.
  if (!ids.resolvesAlone && !inputDoi) {
    // A doi that was given but isn't one (a record's url, say) is a mistake to name, not a missing doi.
    if (givenDoi) throw errors.notADoi(givenDoi);
    throw errors.noDoi(String(input.id ?? ""), false);
  }

  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) throw errors.invalidInput("offset must be a whole number of characters, 0 or more.");
  if (input.maxChars !== undefined && (!Number.isInteger(input.maxChars) || input.maxChars < 1)) {
    throw errors.invalidInput("maxChars must be a whole number of characters, 1 or more.");
  }
  const limit = maxCharsLimit ?? envMaxChars() ?? DEFAULT_MAX_CHARS;
  return { ids, inputDoi, givenDoi, offset, maxChars: Math.min(input.maxChars ?? limit, limit) };
}
