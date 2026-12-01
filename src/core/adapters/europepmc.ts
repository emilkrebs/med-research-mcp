/**
 * Europe PMC adapter.
 *
 * API: GET https://www.ebi.ac.uk/europepmc/webservices/rest/search
 *          ?query={q}&format=json&pageSize={n}&resultType=core
 *
 * Europe PMC mirrors PubMed and adds preprints plus European grant metadata. The
 * `core` result type includes the abstract and full-text links in the search
 * response, so no second fetch is needed. Records carry a `source` (MED, PPR,
 * PMC, CBA, …) and an `id`; we key on `id` and reconstruct the article URL from both.
 * MEDLINE records carry the same NLM PublicationType tags, MeSH headings and
 * retraction/correction links as PubMed, so they classify the same way;
 * preprints are tagged "Preprint". The publisher's JATS article types that Europe PMC lists among
 * the NLM ones are kept apart, in `articleTypes` (see splitPubTypes). A studyTypes or minDesignTier filter narrows
 * the query with PUB_TYPE, as the PubMed client does with [pt], and for `unknown` and the
 * trial designs below the RCT also with NOT PUB_TYPE (see excludedPublicationTypes).
 *
 * Links (`commentCorrectionList` of `core` results; the types we map are in CORRECTION_TYPES below):
 * a preprint with a published version has "Preprint of" with the article's id (source MED), and the
 * article "Preprint in" with the preprint's (source PPR); PubMed's own pairs come through as "Update in"
 * and "Update of". They become UpdateIn and UpdateOf, as PubMed names the preprint pair (see grader.ts for
 * the counts; checked 2026-11-16): PPR1312266 has `{source: "MED", id: "42905201", type: "Preprint of", note:
 * "CrossRef Pre-print loader"}`, and 42905201 `{source: "PPR", id: "PPR1312266", type: "Preprint in"}`.
 * `SRC:PPR AND HAS_PUBLISHED_VERSION:y AND tirzepatide` finds 57 preprints and `HAS_PREPRINT:y AND
 * tirzepatide AND SRC:MED` 179 articles. The `note` names the origin: "CrossRef Pre-print loader",
 * "Link created based on a title-first author match", or "Link created based on another matching version of
 * this preprint"; most links are matches, and we keep them all. Other types (seen: "Comment in", "Comment on") are dropped.
 *
 * Europe PMC matches bare words against full text: `tirzepatide apnea` finds 1,560 records and
 * `TITLE_ABS:tirzepatide AND TITLE_ABS:apnea` 142 (2026-11-16). A query written for PubMed therefore has
 * its field tags translated, by toEuropePmcQuery: [tiab] to TITLE_ABS, [ti] TITLE, [au] AUTH, [pt] PUB_TYPE,
 * [ta] JOURNAL, [la] LANG, [dp] FIRST_PDATE, E_PDATE and P_PDATE, [pmid] EXT_ID with SRC:MED, each compared
 * with PubMed's esearch on live counts (2026-11-16; the numbers are in europepmc-query.ts). TITLE_ABS lacks the author
 * keywords that PubMed's [tiab] covers: it finds 91-95% of PubMed's records and none PubMed lacks. [mh] is
 * removed with every other tag: Europe PMC has no MeSH field, KW holds MeSH headings and author keywords,
 * and PubMed explodes a heading ("Sleep Apnea Syndromes"[mh] 50,220 records, KW 17,963). Europe PMC's
 * own field syntax passes through unchanged. A date range of a search is matched as a [dp] tag is (below): PubMed's
 * publication date matches the electronic and the print date, so PMID 39680131, online 2024-12-16 and in print
 * 2025-07-01, is found by 2024[dp] and by 2025[dp]; creatine[tiab] AND 2024[dp] finds 2,046 records in PubMed,
 * 1,777 with FIRST_PDATE alone and 1,990 with the three date fields (2026-11-16).
 *
 * `core` results name the journal in `journalInfo.journal.title` and a preprint's
 * server in `bookOrReportDetails.publisher`; `journalTitle` exists only in `lite`
 * results. The date is the issue date (`journalInfo.dateOfPublication`, "2026
 * Sep", like PubMed's), else the first publication date; recently added PMC
 * records have neither `pubYear` nor an issue date. `electronicPublicationDate`
 * becomes `epubDate`. A date range is matched against FIRST_PDATE, E_PDATE and P_PDATE, by
 * publicationDateClause, the clause of a [dp] tag: a record is found if its first, electronic or
 * print publication date is in the range. Record 39680131, published online 2024-12-16 and
 * in print 2025-07-01 (issue "2025 Jul"), matches FIRST_PDATE in December 2024 and P_PDATE in
 * July 2025 (2026-10-22); a range of 2025 finds it with the three fields and not with FIRST_PDATE
 * alone (2026-11-16). Preprints have FIRST_PDATE only, so a range matches them as it did.
 * A date sort is not changed by that: it orders by FIRST_PDATE, the earlier of the two dates, as
 * the merged results are, so a search of a range with sort "date" can list a record first
 * published before the range, sorted by that earlier date, as PubMed's can. Sorted by P_PDATE,
 * `semaglutide AND SRC:MED` led with an issue of January 2027 published online in
 * August 2026, and records published online on 2026-10-20 didn't make the first page
 * (2026-10-22).
 *
 * A DOI is looked up with `DOI:"<doi>"` (fetchByDoi), as a `core` search that carries the types and links of any
 * record. Checked 2026-11-27: the DOIs of PMIDs 38711552, 38453139 (both retracted) and 16060722 each found that one
 * record, the retracted ones with "Retracted Publication" in pubTypeList and a "Retraction in" link; the match ignores
 * case (`10.1371/JOURNAL.PMED.0020124` found 16060722), and neither a DOI cut short nor one with a trailing period finds anything.
 *
 * Titles and abstracts carry HTML (`<h4>` section headings, `<sup>`, `<i>`), titles
 * of MEDLINE records sometimes escaped (`&lt;i&gt;`); both are turned into text.
 *
 * Paging: the API ignores `page`; only `cursorMark` pages, also with a sort (checked 2026-10-28).
 * A `cursorMark` is Solr's: base64 of sort values (a score and a document key), not server
 * state, so a remembered one stays valid and a failed request leaves it in place. One the API
 * can't read gets HTTP 503 "temporarily unavailable", like an outage (2026-10-29).
 *
 * Ids are only unique within a source: non-PubMed sources such as CBA (Chinese
 * Biological Abstracts) reuse plain numbers that collide with PMIDs, so those
 * records are keyed `SRC:id` ("CBA:521529"). PubMed records keep the bare PMID;
 * PPR/PMC ids are already prefixed, and other non-numeric ids (AGR "IND…",
 * NBK…, patents) are unique across sources, so they stay as-is.
 */

import { defaultHttp, type AdapterHttp } from "./http.js";
import { RestAdapter } from "./base.js";
import type { AdapterSearchResult } from "./types.js";
import { splitAuthors } from "./authors.js";
import { correctionLink, LINK_TYPES } from "./corrections.js";
import { isoDateBound } from "./dates.js";
import { publicationDateClause, translateForEuropePmc } from "./europepmc-query.js";
import { droppedTagWarnings } from "./europepmc-query-warnings.js";
import { toIso1 } from "./language.js";
import { CursorMemo, MAX_PAGED_RECORDS, nearestCursor, pageWindow, type QueryPaging } from "./paging.js";
import { designPublicationTypes, excludedPublicationTypes } from "../grader.js";
import { canonicalPmid, cleanDoi, isPmcid, isPmid } from "../ids.js";
import { first, strArray, toArray } from "../json-fields.js";
import { STUDY_TYPES } from "../types.js";
import { htmlToText } from "../text.js";
import type { Article, Correction, CorrectionType, SearchInput, StudyType } from "../types.js";

const BASE = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";
/** The bounds a dateRange with one end open is searched with. */
const OPEN_DATE_FROM = "1900-01-01";
const OPEN_DATE_TO = "3000-01-01";
/** The most ids an `idlist` request returns. */
const WALK_PAGE_SIZE = 1000;
/**
 * What a page that reaches the paging limit of a search says: it has no `nextPage`, and would read as the end of the
 * results. Worded like PubMed's (CAP_WARNING in ncbi/esearch.ts), but about the paging: Europe PMC itself goes on, its cursor returned records
 * 10,001 to 10,010 of `diabetes metformin` (2026-11-28). The limit is {@link MAX_PAGED_RECORDS}, which `searchLiterature`
 * applies to every database.
 */
const CAP_WARNING =
  `Paging serves only the first ${MAX_PAGED_RECORDS.toLocaleString("en-US")} records of a Europe PMC search: narrow the query ` +
  `(more specific terms, a dateRange or a studyTypes filter) to reach the rest.`;

/**
 * Europe PMC matches `PUB_TYPE:"x"` as a run of words (any case, punctuation splitting words) in any type string of a
 * record. A record carries more than NLM's types: PMC records and MEDLINE records not yet indexed have the publisher's
 * JATS article type too ("systematic-review", "review-article", "product-review", ...), which the classifier, comparing
 * whole NLM strings, gives no design. An exclusion of a design tag whose words one of them holds would drop such records
 * although the filter keeps them: `unknown` loses a Cochrane review typed only `["systematic-review", "Journal Article"]`
 * (PMID 42803656), and `clinical-trial` a record typed `["Clinical Trial", "systematic-review", "Journal Article"]`
 * (PMID 32895128), which classifies as a clinical trial (2026-11-28: `PUB_TYPE:"systematic-review" AND NOT
 * PUB_TYPE:"Systematic Review"` and `PUB_TYPE:"review-article" AND NOT PUB_TYPE:"Review"` find none). These are the
 * strings of that kind: the JATS article types (https://jats.nlm.nih.gov/publishing/tag-library/1.3/attribute/article-type.html,
 * checked 2026-11-28) and the other type strings sampled from Europe PMC that hold the words of a design tag but are none,
 * among them NLM's Clinical Trial Protocol, Book Review and Scientific Integrity Review. The sample is not the whole index,
 * so a string of this kind that no record of it showed could still match: the post-filter drops the records such an
 * exclusion lets through, and says so, while one it wrongly drops is lost.
 */
const OTHER_TYPES: readonly string[] = [
  // NLM publication types that are no design (not in the classifier's design tags)
  "Clinical Trial Protocol",
  "Book Review",
  "Scientific Integrity Review",
  // JATS article types and other publisher strings
  "book-review",
  "product-review",
  "review-article",
  "systematic-review",
];

/** The words of a type string or tag name: lower case, split at anything that is not a letter or a digit. */
const typeWords = (type: string): string[] => type.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Whether Europe PMC's phrase search for the name `name` finds the type string `type`: its words are a run of the string's. */
function phraseFinds(name: string, type: string): boolean {
  const hay = typeWords(type);
  const needle = typeWords(name);
  return hay.some((_, i) => needle.every((word, j) => hay[i + j] === word));
}

/** The publication types Europe PMC is asked to leave out for a filter: {@link excludedPublicationTypes}, less those it can't phrase. */
export function excludedOnEuropePmc(studyTypes?: readonly StudyType[], minDesignTier?: number): string[] {
  const everyDesign = designPublicationTypes(STUDY_TYPES.filter((t) => t !== "unknown")) ?? [];
  let names = excludedPublicationTypes(studyTypes, minDesignTier).filter((name) => !OTHER_TYPES.some((type) => phraseFinds(name, type)));
  // A phrase also finds the longer design names that hold it ("Meta-Analysis" finds "Network Meta-Analysis"): when one of
  // those is not excluded, the phrase can't be either, as it would take the records of a design the filter keeps.
  for (let before = -1; before !== names.length; ) {
    before = names.length;
    names = names.filter((name) => everyDesign.every((other) => other === name || !phraseFinds(name, other) || names.includes(other)));
  }
  return names;
}

/**
 * The tag a filter asks for. "Clinical Trial" is asked for less the protocols, which are most of what it finds on a topic
 * with few trials: 7 of the 10 records of `tirzepatide apnea` for clinical-trial were protocols (2026-11-27). That loses no
 * record the filter keeps: no protocol carries the tag itself (PubMed: none of the 24,577 `"Clinical Trial Protocol"[pt:noexp]`
 * records has `"Clinical Trial"[pt:noexp]`, and all 24,574 protocols of Europe PMC are MEDLINE records), and the other trial
 * types are asked for by clauses of their own.
 */
function includeType(type: string): string {
  return type === "Clinical Trial" ? `(PUB_TYPE:"Clinical Trial" AND NOT PUB_TYPE:"Clinical Trial Protocol")` : `PUB_TYPE:"${type}"`;
}

interface EpmcResult {
  id?: string;
  source?: string;
  pmid?: string;
  pmcid?: string;
  doi?: string;
  title?: string;
  authorString?: string;
  /** `lite` results only. */
  journalTitle?: string;
  journalInfo?: { journal?: { title?: string }; dateOfPublication?: string };
  /** Preprints: the server, e.g. "medRxiv". */
  bookOrReportDetails?: { publisher?: string };
  pubYear?: string;
  firstPublicationDate?: string;
  electronicPublicationDate?: string;
  abstractText?: string;
  language?: string;
  fullTextUrlList?: { fullTextUrl?: { url?: string }[] };
  pubTypeList?: { pubType?: string | string[] };
  meshHeadingList?: { meshHeading?: { descriptorName?: string }[] };
  /** `type` is a link type ("Retraction in", "Preprint of", …); `source` and `id` name the record linked. */
  commentCorrectionList?: { commentCorrection?: { id?: string; source?: string; type?: string; note?: string }[] };
}

/**
 * Europe PMC link types (lower case) → PubMed CommentsCorrections RefType names: the types PubMed's esummary names (see
 * {@link LINK_TYPES}), and "Preprint of" and "Preprint in", Europe PMC's names for what PubMed calls UpdateIn (the preprint,
 * linking its published article) and UpdateOf (the article, linking its preprint); see the header.
 */
const CORRECTION_LINK_TYPES: ReadonlyMap<string, CorrectionType> = new Map<string, CorrectionType>([
  ...LINK_TYPES,
  ["preprint of", "UpdateIn"],
  ["preprint in", "UpdateOf"],
]);

function toCorrections(list: EpmcResult["commentCorrectionList"]): Correction[] {
  const out: Correction[] = [];
  for (const c of toArray(list?.commentCorrection)) {
    const type = CORRECTION_LINK_TYPES.get((first(c?.type) ?? "").toLowerCase());
    if (!type) continue;
    const id = first(c?.id);
    const link = correctionLink(type, id ? toEpmcId(first(c?.source) ?? "MED", id) : undefined);
    // Europe PMC types that map to one RefType may name one link twice.
    if (!out.some((o) => o.type === link.type && o.id === link.id)) out.push(link);
  }
  return out;
}

interface EpmcResponse {
  hitCount?: number;
  nextCursorMark?: string;
  resultList?: { result?: EpmcResult[] };
}

/** The id we key a record on: `SRC:id` for numeric non-PubMed ids, the raw id otherwise. */
export function toEpmcId(source: string, id: string): string {
  return source !== "MED" && isPmid(id) ? `${source}:${id}` : id;
}

/** Europe PMC query matching exactly the record behind an id produced by `toEpmcId` (any case). */
export function exactIdQuery(id: string): string {
  const prefixed = /^([A-Z]{3}):(\d+)$/i.exec(id);
  if (prefixed) return `EXT_ID:${prefixed[2]} AND SRC:${prefixed[1]!.toUpperCase()}`;
  if (/^PPR\d+$/i.test(id)) return `EXT_ID:${id.toUpperCase()} AND SRC:PPR`;
  if (isPmcid(id)) return `PMCID:${id.toUpperCase()}`;
  if (isPmid(id)) return `EXT_ID:${id} AND SRC:MED`;
  // Non-numeric ids from other sources can't collide with a PMID, so no SRC clause.
  return `EXT_ID:"${id.replace(/"/g, "")}"`;
}

/**
 * Europe PMC's `pubTypeList` holds two vocabularies side by side: NLM's publication types, which PubMed lists too
 * ("Journal Article", "Systematic Review", "Case Reports"), and the publisher's article type from the JATS `article-type`
 * attribute ("research-article", "review-article", "case-report", "systematic-review", "article-commentary"). Of 2,297
 * records sampled on 2026-11-28, 757 of 1,392 MEDLINE records and 331 of 605 PMC records had at least one, and none of
 * the 200 preprints or 100 CBA records; a record is often typed twice, as `["Systematic Review", "systematic-review"]`.
 * So that `publicationTypes` is comparable with PubMed's, the article types go to `articleTypes`, and the classifier reads
 * both lists (see classifyDesign), so no record is graded differently for the split: all 2,297 got the same studyType,
 * designTier and flags from the code before the split.
 *
 * What tells them apart is a capital letter. Every publication type on NLM's list has one (all 194 names on
 * https://www.nlm.nih.gov/mesh/pubtypes.html, checked 2026-11-28), so no NLM name is ever moved, and every JATS value in
 * the sample had none: research-article, review-article, article-commentary, case-report, systematic-review, brief-report,
 * expression-of-concern, correction, methods-article, case-study, meeting-report, news, other. JATS allows any text and
 * warns that publishers vary its case (https://jats.nlm.nih.gov/publishing/tag-library/1.3/attribute/article-type.html),
 * so a capitalised one stays in `publicationTypes`: "Abstract", "Brief Report" and "Meeting Report" (PMC records),
 * "Research article" and "Short communication" (CBA), and "IM" on one MEDLINE record, 128 strings in the sample. Telling
 * them from NLM's names would take a list of those names, which NLM changes (it added Network Meta-Analysis and Human
 * Challenge Trials in 2025): a name missing from the list would be moved to the wrong field until someone updated it.
 */
export function splitPubTypes(types: readonly string[]): { publicationTypes: string[]; articleTypes: string[] } {
  const isArticleType = (type: string): boolean => !/\p{Lu}/u.test(type);
  return { publicationTypes: types.filter((t) => !isArticleType(t)), articleTypes: types.filter(isArticleType) };
}

function toArticle(r: EpmcResult): Article | null {
  const rawId = first(r.id) ?? first(r.pmid);
  if (!rawId) return null;
  const source = first(r.source) ?? "MED";
  const id = toEpmcId(source, rawId);
  const doi = cleanDoi(first(r.doi));
  const language = toIso1(first(r.language)) ?? "en";
  const { publicationTypes, articleTypes } = splitPubTypes(strArray(r.pubTypeList?.pubType));
  const url =
    first(r.fullTextUrlList?.fullTextUrl?.[0]?.url) ?? `https://europepmc.org/article/${source}/${rawId}`;

  const article: Article = {
    id,
    title: htmlToText(first(r.title) ?? "").replace(/\.$/, ""),
    authors: splitAuthors(r.authorString),
    journal:
      first(r.journalTitle) ?? first(r.journalInfo?.journal?.title) ?? first(r.bookOrReportDetails?.publisher) ?? "",
    pubDate: first(r.journalInfo?.dateOfPublication) ?? first(r.firstPublicationDate) ?? first(r.pubYear) ?? "",
    publicationTypes,
    database: "europepmc",
    url,
    language,
  };
  const abstract = htmlToText(first(r.abstractText) ?? "");
  if (abstract) article.abstract = abstract;
  const epubDate = first(r.electronicPublicationDate);
  if (epubDate) article.epubDate = epubDate;
  if (doi) article.doi = doi;
  const pmcid = first(r.pmcid);
  if (pmcid && isPmcid(pmcid)) article.pmcid = pmcid.toUpperCase();
  const mesh = toArray(r.meshHeadingList?.meshHeading).map((h) => first(h?.descriptorName)).filter((m) => m != null);
  if (mesh.length > 0) article.meshHeadings = mesh;
  if (articleTypes.length > 0) article.articleTypes = articleTypes;
  const corrections = toCorrections(r.commentCorrectionList);
  if (corrections.length > 0) article.corrections = corrections;
  return article;
}

/** Pure parser — exposed for testing without the network. */
export function parseEuropePmc(data: EpmcResponse): { count: number; articles: Article[] } {
  const count = Number(data?.hitCount ?? 0);
  const results = data?.resultList?.result ?? [];
  const articles: Article[] = [];
  for (const r of results) {
    const a = toArticle(r);
    if (a) articles.push(a);
  }
  return { count, articles };
}

/**
 * The Europe PMC query for a search: the PubMed query, translated, narrowed by what the filter asks for and leaves out and
 * by the dateRange.
 */
function buildQuery(query: string, input: SearchInput, types: string[] | null, excluded: string[]): string {
  const clauses: string[] = [];
  if (types) clauses.push(`(${types.map(includeType).join(" OR ")})`);
  const from = isoDateBound(input.dateRange?.from, "from");
  const to = isoDateBound(input.dateRange?.to, "to");
  // The date clause comes in parentheses from its helper (it is an OR of three fields), so it is not wrapped again.
  if (from || to) clauses.push(publicationDateClause(from ?? OPEN_DATE_FROM, to ?? OPEN_DATE_TO));
  if (excluded.length > 0) clauses.push(`NOT (${excluded.map((t) => `PUB_TYPE:"${t}"`).join(" OR ")})`);
  // Each clause and the query are in parentheses, so that a clause filters the whole query and not just the last operand of an OR in it.
  return clauses.length > 0 ? [`(${query})`, ...clauses].join(" AND ") : query;
}

/** What every request of a search shares: its query (`query` is the translated one) and its sort. */
function searchParams(input: SearchInput, query: string, types: string[] | null): URLSearchParams {
  const excluded = excludedOnEuropePmc(input.studyTypes, input.minDesignTier);
  const params = new URLSearchParams({ query: buildQuery(query, input, types, excluded), format: "json" });
  if (input.sort === "date") params.set("sort", "FIRST_PDATE_D desc");
  return params;
}

export class EuropePmcAdapter extends RestAdapter {
  readonly id = "europepmc";
  readonly name = "Europe PMC";

  constructor(http: AdapterHttp = defaultHttp({ source: "Europe PMC" })) {
    super(http);
  }

  /** Per query and sort: what its earlier pages learned, so that a later page starts from the nearest `cursorMark` (positions are record offsets). */
  private readonly paging = new CursorMemo();

  /**
   * The ids of the page asked for and the count of the search. A page that reaches the {@link MAX_PAGED_RECORDS}th record of
   * a search with records after it carries a `warning`, since `searchLiterature` gives it no `nextPage`: a page that ends the
   * search is the end, and has none. A PubMed field tag would be searched as a word, so it is translated into the field that
   * holds the same, or removed (toEuropePmcQuery); a removed tag widens the search to the full text, and `warnings` says so
   * for each one, on every page (also past the last, which asks Europe PMC nothing).
   */
  async search(input: SearchInput): Promise<AdapterSearchResult> {
    const types = designPublicationTypes(input.studyTypes, input.minDesignTier);
    if (types?.length === 0) return { count: 0, ids: [] };
    const { query, dropped } = translateForEuropePmc(input.query);
    const tagWarnings = droppedTagWarnings(dropped);
    const result = (count: number, ids: string[]): AdapterSearchResult => ({ count, ids, ...(tagWarnings.length > 0 ? { warnings: tagWarnings } : {}) });
    const { offset, size } = pageWindow(input);
    const base = searchParams(input, query, types);
    const known = this.paging.forQuery(base.toString());

    if (offset > 0 && known.total !== undefined && offset >= known.total) return result(known.total, []);
    const cursor = await this.cursorAt(offset, base, known);
    if (cursor === undefined) return result(known.total ?? 0, []);
    const data = await this.page(base, known, "core", size, cursor);
    const { count, articles } = parseEuropePmc(data);
    this.remember(articles);
    const next = data?.nextCursorMark;
    if (next && next !== cursor) known.cursors.set(offset + (data?.resultList?.result?.length ?? 0), next);
    const capped = offset + size >= MAX_PAGED_RECORDS && count > offset + size;
    return { ...result(count, articles.map((a) => a.id)), ...(capped ? { warning: CAP_WARNING } : {}) };
  }

  /**
   * The `cursorMark` that opens the page at record `offset`: the API pages by cursor only, so the records before it are
   * read as ids, from the nearest cursor an earlier page remembered, and each cursor reached on the way is remembered too.
   * Undefined when the search ends before `offset`.
   */
  private async cursorAt(offset: number, base: URLSearchParams, known: QueryPaging): Promise<string | undefined> {
    let { position, cursor } = nearestCursor(known.cursors, offset) ?? { position: 0, cursor: "*" };
    while (position < offset) {
      const step = Math.min(WALK_PAGE_SIZE, offset - position);
      const data = await this.page(base, known, "idlist", step, cursor);
      const got = data?.resultList?.result?.length ?? 0;
      const next = data?.nextCursorMark;
      if (got < step || !next || next === cursor || offset >= (known.total ?? Infinity)) return undefined;
      position += got;
      cursor = next;
      known.cursors.set(position, cursor);
    }
    return cursor;
  }

  /** One page of the search from `cursor`, with the total it reports kept for the pages that follow. */
  private async page(base: URLSearchParams, known: QueryPaging, resultType: string, pageSize: number, cursor: string): Promise<EpmcResponse> {
    const params = new URLSearchParams(base);
    params.set("resultType", resultType);
    params.set("pageSize", String(pageSize));
    params.set("cursorMark", cursor);
    const data = await this.http.json<EpmcResponse>(`${BASE}?${params.toString()}`);
    if (data?.hitCount != null) known.total = Number(data.hitCount);
    return data;
  }

  /** The first `pageSize` `core` results of a query that is a lookup, not a search that pages. */
  private lookup(query: string, pageSize: number): Promise<EpmcResponse> {
    const params = new URLSearchParams({ query, format: "json", resultType: "core", pageSize: String(pageSize) });
    return this.http.json<EpmcResponse>(`${BASE}?${params.toString()}`);
  }

  /**
   * A PMID as the bare number its MEDLINE records are keyed on, any other id in capitals: Europe PMC looks ids up
   * ignoring case ("pmc6181682", "ppr270079", "cba:644599", "ind609546324" each find their record; 2026-11-28)
   * and writes its own in capitals (none of the up to 100 ids sampled per source from PAT, AGR, CTX, ETH, CBA, PMC
   * and PPR had a lower-case letter). So two spellings of an id are one, and a PMCID or `SRC:id` has the form returned.
   */
  normalizeId(id: string): string {
    const pmid = canonicalPmid(id);
    return isPmid(pmid) ? pmid : pmid.toUpperCase();
  }

  /**
   * The record Europe PMC holds for a DOI, or null when it has none: the first result whose own DOI is that DOI
   * (compared without case), so that a query the API matches loosely can't return another article's record. Throws
   * when the request fails.
   */
  async fetchByDoi(doi: string): Promise<Article | null> {
    // A quote or backslash would end the phrase; a DOI that has one finds no record, as a DOI that is not one does.
    const data = await this.lookup(`DOI:"${doi.replace(/["\\]/g, "")}"`, 5);
    const wanted = doi.toLowerCase();
    return parseEuropePmc(data).articles.find((a) => a.doi?.toLowerCase() === wanted) ?? null;
  }

  protected async fetchOne(id: string): Promise<Article | null> {
    // A bare-id query is a full-text search for that number and returns unrelated
    // papers, so look the record up by EXT_ID + SRC and only accept an exact match.
    const article = parseEuropePmc(await this.lookup(exactIdQuery(id), 1)).articles[0];
    if (!article) return null;
    // A PMCID query returns the record under its PubMed id; anything else must match.
    return article.id.toUpperCase() === id.toUpperCase() || isPmcid(id) ? article : null;
  }
}
