/** The esearch call of a search: the request it is made with, how its response is read, and what a page of it says. */

import { errors } from "../errors.js";
import { designPublicationTypes, excludedPublicationTypes } from "../grader.js";
import { toArray } from "../json-fields.js";
import { parseJson } from "../request.js";
import type { SearchInput } from "../types.js";
import { unknownTerms, unknownWarning, withoutPhrases, type UnknownTerms } from "./unknown-terms.js";

/** esearch serves only the first 9,999 PMIDs of a PubMed search ("'retstart' cannot be larger than 9998"). */
export const ESEARCH_LIMIT = 9_999;
/**
 * The bounds a dateRange with one end open is sent with. esearch applies mindate and maxdate only
 * together: `creatine` counted 73,217 with no date, with mindate=2025 alone and with maxdate=2005
 * alone, but 4,397 for 2025–3000 and 37,610 for 1000–2005 (2026-11-11).
 */
const OPEN_DATE_FROM = "1000";
const OPEN_DATE_TO = "3000";
/**
 * Above this esearch count, a search is served with a warning that names the count and how to narrow it (see
 * {@link broadWarning}). It never refuses: a one-word query such as `diabetes` (1,156,395 records, 2026-11-27) is
 * what a caller tries first, and esearch serves its first page like any other. Refusing is the caller's choice, with
 * `NcbiConfig.broadThreshold` (see ./client.ts).
 */
const BROAD_WARNING_THRESHOLD = 10_000;
export const CAP_WARNING =
  `PubMed serves only the first ${ESEARCH_LIMIT.toLocaleString("en-US")} records of a search: narrow the query ` +
  `(more specific terms, a dateRange or a studyTypes filter) to reach the rest.`;

/** What a search of PubMed asks esearch, apart from which of its PMIDs. */
export interface EsearchPlan {
  /** The parameters every request of the search shares: the term, the dates and the order (none for a date search, which pools two). */
  params: URLSearchParams;
  /** What identifies the search, so that an identical one finds its PMIDs again. */
  key: string;
  /** Whether the PMIDs wanted are the newest by first publication (`sort: "date"`). */
  byDate: boolean;
  /** The publication types the design filter put in the term, those it asks for and those it leaves out. */
  filterTypes: string[];
}

/**
 * The esearch request of a search. A studyTypes or minDesignTier filter narrows the term to the
 * publication types it can keep and away from those that give another design (see designPublicationTypes and
 * excludedPublicationTypes). Undefined when the filter can keep no record, so that there is nothing to ask.
 */
export function planEsearch(input: SearchInput): EsearchPlan | undefined {
  const types = designPublicationTypes(input.studyTypes, input.minDesignTier);
  if (types?.length === 0) return undefined;
  // [pt] includes the narrower types ("Clinical Trial"[pt] finds every RCT), so a type is excluded as a [pt:noexp] tag, which finds
  // just the records that carry it, as the classifier reads them. A tag that no record has is dropped from the NOT without harm.
  const excluded = excludedPublicationTypes(input.studyTypes, input.minDesignTier);
  const term =
    types || excluded.length > 0
      ? `(${input.query})` +
        (types ? ` AND (${types.map((t) => `"${t}"[pt]`).join(" OR ")})` : "") +
        (excluded.length > 0 ? ` NOT (${excluded.map((t) => `"${t}"[pt:noexp]`).join(" OR ")})` : "")
      : input.query;
  const params = new URLSearchParams({ db: "pubmed", term, retmode: "json" });
  if (input.dateRange?.from || input.dateRange?.to) {
    params.set("datetype", "pdat");
    // esearch ignores a mindate or maxdate sent alone, so an open end gets a bound every record is within.
    params.set("mindate", (input.dateRange.from || OPEN_DATE_FROM).replace(/-/g, "/"));
    params.set("maxdate", (input.dateRange.to || OPEN_DATE_TO).replace(/-/g, "/"));
  }
  const byDate = input.sort === "date";
  if (!byDate) params.set("sort", "relevance");
  return {
    params,
    key: `${params.toString()}${byDate ? "&order=first-published" : ""}`,
    byDate,
    filterTypes: [...(types ?? []), ...excluded],
  };
}

/** What a page of a search says of it, in one string; undefined when there is nothing to say. */
export function pageWarning(
  list: { count: number; unknown?: UnknownTerms },
  page: { offset: number; size: number },
  plan: EsearchPlan,
  query: string,
): string | undefined {
  // The page that reaches the 9,999th says the same, and how to narrow, in its own warning.
  const capped = page.offset + page.size >= ESEARCH_LIMIT && list.count > ESEARCH_LIMIT;
  // A phrase of the filter's clauses, the types it asks for and the ones it leaves out, counts as the caller's when the query holds it too.
  const own = plan.filterTypes.filter((t) => !query.toLowerCase().includes(t.toLowerCase()));
  const warnings = [
    ...(capped ? [CAP_WARNING] : list.count > BROAD_WARNING_THRESHOLD ? [broadWarning(list.count)] : []),
    ...[unknownWarning(withoutPhrases(list.unknown, own), list.count)].filter((w) => w !== undefined),
  ];
  return warnings.length > 0 ? warnings.join(" ") : undefined;
}

/** What a search matching `count` records says about it: the count, what PubMed serves of it, and how to narrow. */
function broadWarning(count: number): string {
  return (
    `PubMed matched ${count.toLocaleString("en-US")} records, so the query is broad: it serves only the first ` +
    `${ESEARCH_LIMIT.toLocaleString("en-US")} of them, and the rest can't be reached. Narrow it with [tiab] or [mesh] field tags, ` +
    `more specific terms or AND clauses, a dateRange or a studyTypes filter.`
  );
}

/**
 * esearch's errors about the term it was sent, not about NCBI (checked live 2026-11-27): "Empty Term in the request" for a
 * term with nothing to search (`()`, `((`, `)(`), and "begin 1, end 0, length 1", which reads as a string-index error, for a
 * lone `"`. Both arrive wrapped in "Search Backend failed: … Status: 500 … Search is temporarily unavailable. Please try
 * again later. Details: …", which says nothing of the cause: an outage can read the same. So only the cause that follows is
 * told apart, and any other error stays the outage it reads as. The second is matched by its wording alone: no other term
 * gave it.
 */
const TERM_ERROR = /\bempty term\b|\bbegin \d+, end \d+, length \d+\b/i;

/** The PMIDs of an esearch response, how many records the search matched, and the words that none of them contains. */
export interface EsearchResult {
  count: number;
  pmids: string[];
  unknown?: UnknownTerms;
}

/** An esearch response body as its {@link EsearchResult}. Throws INVALID_INPUT for a term esearch can't read, PARSE_FAILURE for any other error it reports. */
export function parseEsearch(body: string): EsearchResult {
  const data = parseJson<{
    esearchresult?: {
      count?: string;
      idlist?: string[];
      querytranslation?: string;
      errorlist?: { phrasesnotfound?: unknown };
      warninglist?: { quotedphrasesnotfound?: unknown };
      ERROR?: string;
    };
    ERROR?: string;
  }>(body, "esearch");
  const errorMessage = data.esearchresult?.ERROR ?? data.ERROR;
  if (errorMessage) {
    if (TERM_ERROR.test(errorMessage)) {
      // The same query fails every time, and PubMed's "temporarily unavailable" is not the cause: say what to change.
      throw errors.invalidInput(
        `PubMed couldn't read the query (it said "${errorMessage.split("Details:").at(-1)?.trim() || errorMessage}"). This is not an outage, ` +
          `and retrying won't help. Send words or a quoted phrase, e.g. "sleep apnea" AND tirzepatide, and check that every ` +
          `quote and parenthesis encloses one.`,
      );
    }
    throw errors.parseFailure(`esearch error: ${errorMessage}`);
  }
  const count = Number(data.esearchresult?.count ?? 0);
  const { errorlist, warninglist, querytranslation } = data.esearchresult ?? {};
  const unknown = unknownTerms(errorlist?.phrasesnotfound, warninglist?.quotedphrasesnotfound, querytranslation);
  return { count, pmids: toArray(data.esearchresult?.idlist), ...(unknown ? { unknown } : {}) };
}
