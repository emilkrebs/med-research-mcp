/** What a search input must satisfy before any database is asked. */

import { isoDateBound } from "../adapters/dates.js";
import { isIso639_1, normalizeLanguage } from "../adapters/language.js";
import { MAX_PAGED_RECORDS, pageWindow } from "../adapters/paging.js";
import { errors } from "../errors.js";
import { formatCount } from "../prose.js";
import type { SearchInput } from "../types.js";

/**
 * Whether the query holds a term to search for: a letter or digit left once the bracketed field tags (`[tiab]`) and the
 * operators AND, OR and NOT standing alone (upper case, between spaces or parentheses; `"AND"` in quotes is a word) are
 * set aside. `tirzepatide NOT mice` and `"sleep apnea"[tiab]` have one, `NOT`, `AND OR` and `[tiab]` have none.
 */
function hasSearchTerm(query: string): boolean {
  const terms = query.replace(/\[[^\]]*\]/g, " ").replace(/(?<![^\s()])(?:AND|OR|NOT)(?![^\s()])/g, " ");
  return /[\p{L}\p{N}]/u.test(terms);
}

function validateQuery(query: string | undefined): void {
  if (!query?.trim()) throw errors.invalidInput("The query is empty.");
  // esearch fails on `()` and on a lone `"` with "temporarily unavailable", which no retry clears. With a design filter it
  // matched a query of no term against every record of the filter's publication types: `()` 1,065,791 for Clinical Trial,
  // `NOT` and `[tiab]` 1,287,132 at minDesignTier 2 (2026-11-27, 2026-11-28). `*`, `-` and `[` found nothing. None is a search.
  if (!hasSearchTerm(query)) {
    throw errors.invalidInput(
      `The query has no search term, so there is nothing to search for: punctuation, the operators AND, OR and NOT, and ` +
        `field tags such as [tiab] are not terms. Send words or a quoted phrase, e.g. sleep apnea or "sleep apnea"[tiab] AND tirzepatide.`,
    );
  }
}

function validateAbstractLimit(abstractMaxChars: number | undefined): void {
  if (abstractMaxChars !== undefined && (!Number.isInteger(abstractMaxChars) || abstractMaxChars < 0)) {
    throw errors.invalidInput("abstractMaxChars must be a whole number, 0 or more.");
  }
}

function validateLanguage(given: string | undefined): void {
  const language = normalizeLanguage(given);
  if (language !== undefined && !isIso639_1(language)) {
    // PubMed's own codes have three letters; they go into the query, as a [la] tag.
    const tag = /^[a-z]{3}$/.test(language) ? " PubMed's three-letter codes go in the query as a tag, as in eng[la] for English." : "";
    throw errors.invalidInput(
      `language ${JSON.stringify(given)} is not an ISO 639-1 code. Send a two-letter code such as "en", "de" or "ru" ` +
        `(a tag such as "en-US" is read as "en"), or leave language out.${tag}`,
    );
  }
}

function validatePage(input: SearchInput): void {
  if (input.page === undefined) return;
  if (!Number.isInteger(input.page) || input.page < 1) throw errors.invalidInput("page must be a whole number, 1 or more.");
  const { offset } = pageWindow(input);
  if (offset >= MAX_PAGED_RECORDS) {
    throw errors.invalidInput(
      `Page ${input.page} starts at record ${formatCount(offset + 1)}, but paging reaches only the first ` +
        `${formatCount(MAX_PAGED_RECORDS)} records of a search. Narrow the query instead: more specific terms, ` +
        `a dateRange or studyTypes.`,
    );
  }
}

function validateDateRange(dateRange: SearchInput["dateRange"]): void {
  const { from, to } = dateRange ?? {};
  const start = from ? isoDateBound(from, "from") : undefined;
  const end = to ? isoDateBound(to, "to") : undefined;
  for (const [value, parsed] of [
    [from, start],
    [to, end],
  ] as const) {
    if (value && !parsed) throw errors.invalidInput(`${JSON.stringify(value)} is not a date. Use YYYY-MM-DD, YYYY-MM or YYYY.`);
  }
  if (start && end && start > end) throw errors.invalidInput(`dateRange.from (${from}) is after dateRange.to (${to}).`);
}

/**
 * Throws INVALID_INPUT for an empty query, one with no search term, an unreachable page, a bad abstract limit, a language
 * that is no ISO 639-1 code, or a date range PubMed would silently ignore.
 */
export function validateSearch(input: SearchInput): void {
  validateQuery(input.query);
  validateAbstractLimit(input.abstractMaxChars);
  validateLanguage(input.language);
  validatePage(input);
  validateDateRange(input.dateRange);
}
