/**
 * The warnings of a search that come from the search itself, not from one database's reading of the query: what each says
 * and when it applies. The warnings about a design filter (`studyTypes`, `minDesignTier`) are in grader.ts, and a
 * database's own are the adapters'.
 */

import type { DatabaseAdapter } from "../adapters/registry.js";
import type { EmptyReason } from "../adapters/types.js";
import { hasEuropePmcSyntax, unquotedHyphenNames } from "../adapters/europepmc-query.js";
import { isMedResearchError } from "../errors.js";
import { joinList, quote } from "../prose.js";
import type { DateRange, SearchInput } from "../types.js";
import type { ProbeOutcome } from "./probe.js";

/** The warnings that are there, in the order given. */
export function presentWarnings(...candidates: (string | undefined)[]): string[] {
  return candidates.filter((warning): warning is string => warning !== undefined);
}

/** "PubMed / NCBI" → "PubMed", "ChinaXiv (via ChinaRxiv)" → "ChinaXiv": a database as a warning names it. */
function shortName(name: string): string {
  return name.replace(/\s*[(/].*$/, "");
}

/** "2020 to 2021", "from 2020" or "up to 2021": the range as the caller gave it; undefined for a range with no bound. */
function describeRange(range: DateRange | undefined): string | undefined {
  const { from, to } = range ?? {};
  return from && to ? `${from} to ${to}` : from ? `from ${from}` : to ? `up to ${to}` : undefined;
}

/** Whether the search has a design filter: studyTypes, or a minDesignTier above 0. */
function hasDesignFilter({ studyTypes, minDesignTier }: Pick<SearchInput, "studyTypes" | "minDesignTier">): boolean {
  return Boolean(studyTypes?.length || minDesignTier);
}

/** The warning for databases left out of a search because a design filter would empty them (see {@link DatabaseAdapter.designMetadata}). */
export function skippedWarning(skipped: DatabaseAdapter[]): string {
  return (
    `${skipped.map((a) => a.name).join(" and ")} not searched: ${skipped.length > 1 ? "their" : "its"} records carry no ` +
    `design metadata, so the studyTypes/minDesignTier filter would keep none. Search without the filter and read the abstracts.`
  );
}

/** A letter of a CJK script (Han, Hiragana, Katakana, Hangul) or of Cyrillic. */
const NON_ENGLISH_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}]/u;

/**
 * Those of `adapters` that match a query against English text only (see {@link DatabaseAdapter.englishOnly}), when the
 * query holds a letter of a CJK or Cyrillic script; none for any other query. The query is never translated.
 */
export function englishOnlyFor(query: string, adapters: DatabaseAdapter[]): DatabaseAdapter[] {
  return NON_ENGLISH_LETTER.test(query) ? adapters.filter((adapter) => adapter.englishOnly) : [];
}

/** The warning for a query in a CJK or Cyrillic script, searched in databases that read English only. */
function englishOnlyWarning(adapters: DatabaseAdapter[]): string {
  const names = joinList(adapters.map((a) => shortName(a.name)));
  return (
    `The query holds CJK or Cyrillic letters, but ${names} ${adapters.length > 1 ? "are" : "is"} searched in English: ChinaRxiv ` +
    `matches a query against its English machine translation, so the query finds little or nothing there. ` +
    `Query ${names} in English; the query is not translated.`
  );
}

/**
 * The warning for a `language` that databases of the search don't act on (see {@link DatabaseAdapter.languages}): it names
 * them, says which codes those that read any do apply, and where one filters through the query instead.
 */
function languageWarning(language: string, unapplied: DatabaseAdapter[]): string {
  const names = (list: DatabaseAdapter[]): string => joinList(list.map((a) => shortName(a.name)));
  const partial = unapplied.filter((a) => a.languages?.length);
  const none = unapplied.filter((a) => !a.languages?.length);
  const applies = [...new Set(partial.flatMap((a) => a.languages!))].map((code) => JSON.stringify(code));
  return (
    `language ${JSON.stringify(language)} was not applied to ${names(unapplied)}.` +
    (partial.length > 0 ? ` ${names(partial)} ${partial.length > 1 ? "apply" : "applies"} only ${joinList(applies)}.` : "") +
    (none.length > 0 ? ` To filter ${names(none)} by language, add a language tag to the query, as in ger[la] for German.` : "")
  );
}

/**
 * The warnings about the language of a search, on every page: the query in a script that the `inEnglish` databases don't
 * read, then a `language` that some of the `searched` databases don't act on (a different matter: it is not the language of
 * the query).
 */
export function languageWarnings(language: string | undefined, searched: DatabaseAdapter[], inEnglish: DatabaseAdapter[]): string[] {
  const unapplied = language ? searched.filter((a) => !a.languages?.includes(language)) : [];
  return presentWarnings(
    inEnglish.length > 0 ? englishOnlyWarning(inEnglish) : undefined,
    language && unapplied.length > 0 ? languageWarning(language, unapplied) : undefined,
  );
}

/** The warning for a database that failed, with the reason in the words of the error that a caller can act on. */
export function searchFailedWarning(adapter: DatabaseAdapter, err: unknown): string {
  const reason = isMedResearchError(err) ? err.userMessage : err instanceof Error ? err.message : String(err);
  return `${adapter.name} search failed: ${reason}`;
}

/** One warning for several databases that report the same empty-result reason (see {@link EmptyReason}). */
const SHARED_EMPTY_WARNING: Record<EmptyReason, (names: string[]) => string> = {
  "every-word": (names) =>
    `${joinList(names)} matched nothing: they return only records containing every word of the query and treat ` +
    `AND/OR as words. Try one or two key words.`,
};

/** A database's own warning for an empty result, with the reason behind it (see {@link EmptyReason}). */
export interface EmptyReport {
  reason: EmptyReason;
  warning: string;
}

/**
 * Databases that found nothing for the same reason say so once, naming them all, in the order requested; one database
 * says it in its own words. One that reads English only, asked in another script, is explained by the warning of
 * {@link languageWarnings}, not by the number of words.
 */
export function sharedEmptyWarnings(
  results: { adapter: DatabaseAdapter; reported: EmptyReport | undefined }[],
  inEnglish: DatabaseAdapter[],
): string[] {
  const byReason = new Map<EmptyReason, { name: string; warning: string }[]>();
  for (const { adapter, reported } of results) {
    if (!reported || inEnglish.includes(adapter)) continue;
    byReason.set(reported.reason, [...(byReason.get(reported.reason) ?? []), { name: adapter.name, warning: reported.warning }]);
  }
  return [...byReason].map(([reason, group]) => (group.length > 1 ? SHARED_EMPTY_WARNING[reason](group.map((g) => g.name)) : group[0]!.warning));
}

/**
 * Europe PMC's total as a multiple of PubMed's from which a search with an unquoted name with a hyphen is warned about.
 * Measured 2026-11-28 (the totals of one search each, Europe PMC's over PubMed's): unquoted, `TB-500` 87,494 over 32 (2,734),
 * `SS-31` 375,947 over 290 (1,296), `PT-141` 59,287 over 123 (482) and `MOTS-c` 10,803 over 269 (40.2); quoted, 3.1 to 7.2.
 * The names `COVID-19`, `IL-6`, `BRCA1`, `HbA1c` and `SGLT2` unquoted, 2.1 to 8.7. 20 lies between 8.7 and 40.2. Queries
 * of ordinary words reach it too, because Europe PMC searches full text (`zinc common cold` 207, `magnesium sleep` 32, `intermittent
 * fasting weight loss` 21), which is why a query needs such a name as well.
 */
const INFLATED_TOTAL_RATIO = 20;

/** A count as the warnings write it: "1,065,791". */
const formatCount = (count: number): string => count.toLocaleString("en-US");

/**
 * The warning for a search of PubMed and Europe PMC, both answering, where Europe PMC found at least
 * {@link INFLATED_TOTAL_RATIO} times what PubMed did and the query has an unquoted name with a hyphen (see
 * {@link unquotedHyphenNames}), which it reads as separate words, and holds none of Europe PMC's own `FIELD:value` syntax. It needs no request: the totals are in hand. A PubMed
 * total of 0 counts as 1, so that Europe PMC's total alone, 20 or more, is what decides then (measured 2026-11-28, with
 * PubMed finding none: `XQ-4471` 22 records unquoted and 0 quoted, `RK-9082` 119 and 0, `AB-12345` 825 and 9, `QV-58` 3,061
 * and 7, `ZZ-31` 38,115 and 12, `KX-7` 19,952 and 19).
 */
export function inflatedTotalWarning(query: string, results: { adapter: DatabaseAdapter; count: number; failed: boolean }[]): string | undefined {
  const pubmed = results.find((r) => r.adapter.id === "pubmed" && !r.failed);
  const europePmc = results.find((r) => r.adapter.id === "europepmc" && !r.failed);
  if (!pubmed || !europePmc || europePmc.count < INFLATED_TOTAL_RATIO * Math.max(pubmed.count, 1)) return undefined;
  // PubMed reads Europe PMC's own `FIELD:value` syntax (`SRC:PPR`) as words, so the two totals are of different searches.
  if (hasEuropePmcSyntax(query)) return undefined;
  const names = unquotedHyphenNames(query);
  if (names.length === 0) return undefined;
  const found =
    pubmed.count === 0
      ? `Europe PMC found ${formatCount(europePmc.count)} records where PubMed found none`
      : `Europe PMC found ${formatCount(europePmc.count)} records, ${formatCount(Math.round(europePmc.count / pubmed.count))} times PubMed's ${formatCount(pubmed.count)}`;
  const quotedNames = joinList(names.map(quote));
  return names.length === 1
    ? `${found}, and the query has a name with a hyphen that is not quoted (${names[0]}). Europe PMC searches the full text and reads the ` +
        `hyphen as a space, so it counts every record holding ${joinList(names[0]!.split("-").map(quote))}, not only those ` +
        `that name ${names[0]}. Quote it to search the name as a phrase: ${quotedNames}.`
    : `${found}, and the query has names with a hyphen that are not quoted (${joinList(names)}). Europe PMC searches the full text and ` +
        `reads a hyphen as a space, so it counts every record holding the parts of a name, not only those that name it. Quote them ` +
        `to search the names as phrases: ${quotedNames}.`;
}

/**
 * The one warning a zero-result search gets from its probes, or undefined when they found nothing to say:
 * per word whose removal gives hits, the count and the databases; or, when removing any single word still gives none in
 * every database probed, that two or more words are too specific together. That claim needs an answer for every probe
 * of every database probed (a probe that failed leaves it unsaid), and a search without a design filter, which would
 * explain the zero by itself (see {@link zeroResultWarning}). A dateRange or design filter applies to the counts.
 */
export function describeProbes(words: string[], outcomes: ProbeOutcome[], input: SearchInput): string | undefined {
  const records = (count: number, first: boolean, name: string): string =>
    `${formatCount(count)}${first ? ` record${count === 1 ? "" : "s"}` : ""} in ${shortName(name)}`;
  const findings = words
    .map((word, i) => ({
      word,
      hits: outcomes.flatMap(({ adapter, counts }) => ((counts[i] ?? 0) > 0 ? [{ adapter, count: counts[i]! }] : [])),
    }))
    .filter((f) => f.hits.length > 0);
  const range = describeRange(input.dateRange);
  const designFilter = hasDesignFilter(input);
  const within = [...(range ? [`dateRange ${range}`] : []), ...(designFilter ? ["the studyTypes/minDesignTier filter"] : [])];
  const inLimits = within.length > 0 ? ` within ${joinList(within)}` : "";

  if (findings.length > 0) {
    const clauses = findings.map(({ word, hits }, i) => {
      const where = joinList(hits.map((h, j) => records(h.count, i === 0 && j === 0, h.adapter.name)));
      return i === 0 ? `Without "${word}" the query matches ${where}` : `without "${word}", ${where}`;
    });
    return `${clauses.join("; ")}${inLimits}.`;
  }
  if (designFilter || outcomes.length === 0 || outcomes.some(({ counts }) => counts.some((c) => c === undefined))) return undefined;
  return (
    `Leaving out any one word still matches nothing in ${joinList(outcomes.map((o) => shortName(o.adapter.name)))}${inLimits}, ` +
    `so two or more words are too specific together${range ? ", or the dateRange is too narrow" : ""}. ` +
    `This is not evidence of absence: try fewer, more general keywords${range ? ", or no dateRange" : ""}.`
  );
}

/**
 * The warning for a search that found nothing in any database, answered by the probes of its words when they had
 * something to say (`probeWarning`, see {@link describeProbes}); otherwise by the dateRange, which does not explain a zero
 * by itself, or, for a search without a design filter, by the number of words. A search with a design filter, which does
 * explain a zero (with the warnings of grader.ts), gets none. `databaseCount` is the number of databases searched.
 */
export function zeroResultWarning(input: SearchInput, probeWarning: string | undefined, databaseCount: number): string | undefined {
  if (probeWarning) return probeWarning;
  const oneWord = !/\s/.test(input.query.trim());
  const range = describeRange(input.dateRange);
  if (range) {
    return (
      `No record matched the query "${input.query}" within dateRange ${range}. This is not evidence ` +
      `of absence: retry without the dateRange, or ${oneWord ? "with a synonym" : "with fewer keywords"}.`
    );
  }
  if (hasDesignFilter(input)) return undefined;
  return oneWord
    ? `No record matched the query "${input.query}". This is not evidence of absence: try a synonym or another ` +
        `spelling${databaseCount === 1 ? ", or another database" : ""}.`
    : `No record matched every term of the query "${input.query}". This is not evidence of absence: ` +
        `retry with fewer, more general keywords.`;
}

/** The warning for a page past the end of the results of the databases that answered (`someFailed`: of those that did). */
export function pastLastPageWarning(page: number, someFailed: boolean): string {
  const databases = someFailed ? "databases that answered" : "databases searched";
  return `Page ${page} is past the last result: the ${databases} have no more records for this query.`;
}
