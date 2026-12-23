/**
 * Shared types for the med-research-mcp core library.
 * No MCP or runtime dependency — safe to import from anywhere.
 */

/**
 * Study designs, ordered by design tier (see `DESIGN_TIER` in grader.ts).
 *
 * The classifier assigns a label only when NLM metadata establishes it; the
 * generic `clinical-trial` and `observational` labels say as much as the
 * metadata does and no more. `cohort`, `case-control`, `cross-sectional` and
 * `in-vitro` are never assigned from metadata (MeSH design headings proved too
 * imprecise); they exist for designs read from an abstract. `review` is a
 * review article not indexed as systematic. `unknown`: no design metadata —
 * unclassified, not weak.
 */
export const STUDY_TYPES = [
  "meta-analysis",
  "systematic-review",
  "randomized-controlled-trial",
  "cohort",
  "non-randomized-trial",
  "clinical-trial",
  "observational",
  "case-control",
  "cross-sectional",
  "case-report",
  "review",
  "animal-study",
  "in-vitro",
  "unknown",
] as const;

export type StudyType = (typeof STUDY_TYPES)[number];

/**
 * Facts about a record, read from its database metadata. `retracted`, `notice`,
 * `protocol` and `editorial` mean the record is not usable as evidence, so its
 * `designTier` is 0; the rest are warnings that leave the tier alone. `updated`:
 * a newer version exists, which `corrections` names (an updated review; for a
 * preprint, its published article). `machine-translated` and
 * `machine-generated-abstract` describe the text of a ChinaXiv or RussiaRxiv
 * record, not the study.
 */
export const RECORD_FLAGS = [
  "retracted",
  "notice",
  "protocol",
  "editorial",
  "expression-of-concern",
  "corrected",
  "updated",
  "animals-not-humans",
  "preprint",
  "letter",
  "machine-translated",
  "machine-generated-abstract",
] as const;

export type RecordFlag = (typeof RECORD_FLAGS)[number];

/**
 * Links from a record to the records that correct, retract or supersede it, and the one link back, as
 * PubMed's CommentsCorrections RefType names (Europe PMC's "Retraction in" etc. are mapped to these).
 * NLM's definitions: "UpdateIn cites the reference containing an update to the article", "UpdateOf cites
 * the article being updated" (see grader.ts). PubMed uses the pair for a preprint and its journal article
 * too: the preprint has `UpdateIn` with the article's PMID, the article `UpdateOf` with the preprint's
 * (checked 2026-11-16, see grader.ts), and Europe PMC's "Preprint of" and "Preprint in" are mapped to them.
 * `UpdateOf` is the one link that is no notice about the record: the record is the newer one, and has no flag.
 */
export const CORRECTION_TYPES = ["RetractionIn", "ExpressionOfConcernIn", "ErratumIn", "UpdateIn", "UpdateOf"] as const;

export type CorrectionType = (typeof CORRECTION_TYPES)[number];

export interface Correction {
  type: CorrectionType;
  /**
   * Id of the linked record, in the form its database gives it: the notice (`RetractionIn`, `ExpressionOfConcernIn`,
   * `ErratumIn`), the newer version (`UpdateIn`: for a preprint, the journal article) or the earlier one
   * (`UpdateOf`: for a journal article, its preprint). A PMID or a Europe PMC id such as "PPR1312266";
   * absent for a link to a record the database doesn't hold.
   */
  id?: string;
}

/** Raw article metadata as returned by NCBI (esummary + efetch merged). */
export interface Article {
  /**
   * The record's own id in its database, as the database gives it: a PMID ("12345678") for PubMed and for Europe PMC's
   * MEDLINE records, Europe PMC's own id for its other records ("PPR1244531", "CBA:521529", "PMC…"), "chinaxiv-…" for
   * ChinaXiv and "ru-…" for RussiaRxiv. `isPmidRecord` (exported by the core) tells the records whose id is a PMID.
   */
  id: string;
  title: string;
  abstract?: string;
  /**
   * The abstract is cut short: a ChinaXiv or RussiaRxiv search preview, or a search that asked
   * for shortened abstracts. `literature_fetch` returns the whole abstract.
   */
  abstractTruncated?: boolean;
  authors: string[];
  journal: string;
  /** Publication date as reported by the source database (e.g. "2021 Mar 15" or "2021"): the issue date when there is one. */
  pubDate: string;
  /**
   * Electronic publication date, when the database reports one (PubMed "2018 Sep 20", Europe PMC
   * "2024-12-16"). A dateRange filter also matches it, so a record published online within the
   * range can show a later pubDate.
   */
  epubDate?: string;
  doi?: string;
  /**
   * NLM PublicationType tags (PubMed, Europe PMC), as PubMed lists them ("Journal Article", "Systematic Review"). Empty
   * for databases without them. A Europe PMC record's own list also holds the publisher's article types
   * ("research-article", "systematic-review"); those are in {@link articleTypes}, so that this list reads as PubMed's.
   */
  publicationTypes: string[];
  /**
   * The publisher's article types of a Europe PMC record, as JATS names them in its `article-type` attribute
   * ("research-article", "review-article", "case-report", "article-commentary", "systematic-review"): the type strings
   * Europe PMC lists with the NLM ones, those with no capital letter (see europepmc.ts). The classifier reads them with
   * {@link publicationTypes}. Absent when the record has none, and for every other database. A summary cached before
   * this field existed may still hold them in `publicationTypes` until it expires.
   */
  articleTypes?: string[];
  /** MeSH descriptor names assigned by NLM (PubMed, Europe PMC). Absent until a record is MEDLINE-indexed. */
  meshHeadings?: string[];
  /**
   * Retraction, expression of concern, erratum, newer version (for a preprint, its published article) or
   * earlier version (for a published article, its preprint) linked to this record (PubMed, Europe PMC).
   */
  corrections?: Correction[];
  /**
   * The trial registry numbers PubMed lists for the record (the DataBankList of its efetch XML): `registry` is one of
   * NLM's trial registries, as NLM spells it ("ClinicalTrials.gov", "ISRCTN"), and `id` the number there, as PubMed writes
   * it. Data repositories in the same list (GenBank, GEO, …) are left out. Absent when PubMed lists none, which doesn't say
   * that no trial was registered. Europe PMC's `core` result has no such field, only what the abstract's text says (checked
   * on PMID 38912654, 2026-12-23), so its records have none unless a search merged one with PubMed's copy; ChinaXiv and
   * RussiaRxiv records have none either.
   */
  registrations?: { registry: string; id: string }[];
  /** IDs cited by this article in the source database. */
  references?: string[];

  /**
   * Source database — one of the adapter ids ("pubmed", "europepmc", "chinaxiv",
   * "russiarxiv"). Treated as "pubmed" when absent, so all
   * existing code keeps working without setting it. Non-PubMed adapters
   * always set it. When set, `id` holds the database-specific id.
   */
  database?: string;
  /** Direct URL to the article page on the source database. */
  url?: string;
  /** Language of the article (ISO 639-1). Treated as "en" when absent. */
  language?: string;
  /** PubMed Central id, for records that have one (PubMed, Europe PMC). `literature_fulltext` takes it as an id. */
  pmcid?: string;
  /** The record a translated copy was made from (ChinaXiv, Math-Net.Ru, …), for checking the original. */
  originalUrl?: string;
  /** Title and abstract are a machine translation into English (ChinaXiv and RussiaRxiv records). */
  machineTranslated?: boolean;
  /** The abstract was written by the database, not the authors (most RussiaRxiv records). */
  machineGeneratedAbstract?: boolean;
}

/** An article with its study design classified from NLM metadata. */
export interface GradedArticle extends Article {
  /** From NLM PublicationType tags; `unknown` when the record has none that names a design. */
  studyType: StudyType;
  /**
   * 0–5 rank of the design for "does this intervention help?" questions
   * (OCEBM 2011 levels, see grader.ts) — not an appraisal of the study. 0 when a
   * flag marks the record as not usable as evidence. `null` when the rank is
   * unknown: no design metadata, or a systematic review / meta-analysis whose
   * pooled study designs are not indexed.
   */
  designTier: number | null;
  /** Retracted, notice, expression of concern, … — see {@link RECORD_FLAGS}. Absent when none apply. */
  flags?: RecordFlag[];
}

export interface DateRange {
  /** YYYY-MM-DD */
  from?: string;
  /** YYYY-MM-DD */
  to?: string;
}

export interface SearchInput {
  /** Search query, supports PubMed field tags like `[tiab]`, `[mesh]`, `[au]` on the pubmed database. */
  query: string;
  /**
   * Source database(s) for {@link searchLiterature}. A single id ("pubmed",
   * "europepmc", "chinaxiv", "russiarxiv"), an array of ids, or "all" to fan
   * out to every adapter. Defaults to "pubmed" when omitted.
   */
  database?: string | string[];
  /** Results per database and page. Default 10, hard cap 50. */
  maxResults?: number;
  /** Page of results, from 1: page n holds each database's records (n−1)·maxResults+1 to n·maxResults. Default 1. A page starting past the 10,000th record is refused. */
  page?: number;
  /** Drop results below this design tier (0–5). Results with an unknown tier are dropped too. Default: keep all. Narrows the query like `studyTypes`. */
  minDesignTier?: number;
  /**
   * Keep only these study types. Default (or empty): all. PubMed and Europe PMC are
   * queried for the publication types that can produce them, so `total` counts candidates.
   */
  studyTypes?: StudyType[];
  dateRange?: DateRange;
  /**
   * "relevance" (default): each database's relevance order, re-sorted by design tier when merged.
   * "date": newest first by the earlier of pubDate and epubDate, across databases.
   */
  sort?: "relevance" | "date";
  /**
   * Content language, a two-letter ISO 639-1 code in any case, or a locale tag read by its primary subtag ("en-US" is
   * "en"); any other value is INVALID_INPUT, and a blank one is none.
   * Only "ru" is applied, by ChinaXiv (it searches the Russian collection) and RussiaRxiv (all Russian); for any other
   * code a warning names the databases searched that it was not applied to (see `DatabaseAdapter.languages`).
   */
  language?: string;
  /**
   * The most characters an abstract keeps in the results; a whole number, 0 or more. Longer ones are cut at a
   * word boundary and end with "…" (within the limit), and the article gets `abstractTruncated`. When the first word
   * and the "…" don't fit, there is no boundary to cut at and that word is cut where it stands ("Supplementing" at 5
   * becomes "Supp…"); 1 leaves no room for a letter before the "…", so the abstract is left out, as 0 does, and the
   * flag still says there was one. Default: whole abstracts. `literature_fetch` always returns the whole abstract.
   */
  abstractMaxChars?: number;
}

/** The filters a search was given, as {@link SearchOutput.filters} echoes them. */
export type SearchFilters = Pick<SearchInput, "dateRange" | "studyTypes" | "minDesignTier">;

export interface SearchOutput {
  articles: GradedArticle[];
  /**
   * Hits reported by the databases searched, summed, before paging and de-duplication (of the narrowed query,
   * with a design filter): a record that two databases hold counts twice, so `total` can exceed what
   * the pages hold. With several databases, `totalByDatabase` has each one's count.
   */
  total: number;
  /** Each database's own hit count, by adapter id; set when more than one database was searched. A failed one is left out. */
  totalByDatabase?: Record<string, number>;
  query: string;
  /**
   * Ids of the databases searched, in order. A database skipped because a design filter would keep none of its
   * records is not in it; one that failed is, with a warning saying so.
   */
  databases: string[];
  /** What the search filtered by, as given; absent when it gave no dateRange, studyTypes or minDesignTier. */
  filters?: SearchFilters;
  page: number;
  /** The records per database the page holds: ask for nextPage with it, as pages of another size start elsewhere. */
  maxResults: number;
  /** The page to ask for next; absent when no database searched has records past this page, or paging can't reach them. */
  nextPage?: number;
  warnings?: string[];
}

export interface FetchInput {
  /** One or more database-specific ids to fetch. */
  ids: string[];
}

export interface LiteratureFetchInput {
  /** One or more database-specific ids to fetch. */
  ids: string[];
  /** Which database the ids belong to ("pubmed", "europepmc", "chinaxiv", "russiarxiv"). */
  database: string;
}

export interface FetchOutput {
  /** Classified like search results (studyType, designTier, flags), with MeSH headings kept. */
  articles: GradedArticle[];
  /** IDs that could not be found or fetched, as the caller sent them (trimmed), so they can be matched up. */
  missing: string[];
  warnings?: string[];
}

/**
 * How a full text was obtained: Europe PMC's full-text API by PMCID, an open-access copy
 * Unpaywall located, the institutional proxy, the DOI directly, or ChinaRxiv's machine
 * translation of a ChinaXiv or RussiaRxiv record. `none` means only the abstract (or
 * nothing) is available.
 */
export type FulltextSource = "europepmc" | "unpaywall" | "proxy" | "direct" | "chinarxiv" | "none";

export interface FulltextInput {
  /**
   * A PMID, a PMCID ("PMC…"), an id of Europe PMC's other records as `literature_search` returns it ("PPR…"
   * preprints, "CBA:…", "IND…", with any prefix) or a ChinaXiv or RussiaRxiv id ("chinaxiv-…", "ru-…"), each
   * on its own. A bare number is a PMID, and so is one written "PMID:9500320" or "MED:9500320" (Europe PMC's prefix
   * for PubMed records); the result's `id` is the number. An id none of them knows needs `doi`.
   */
  id: string;
  /**
   * DOI, as "10.…", "doi:10.…" or a link to doi.org (https://doi.org/10.…, with or without the scheme, `dx.` or `www.`
   * before the host, the DOI's slash as %2F or not); a record's url is not one. Needed only for an id outside
   * the list above, which Europe PMC has no record of. With a PMID it must be the DOI of that PMID's
   * record, which is read to check it: a different one is refused (INVALID_INPUT), and a PMID without it
   * takes the record's DOI; any Europe PMC id without it takes the DOI of Europe PMC's record, if it has one.
   */
  doi?: string;
  /** Character position in the full text to return it from: a previous call's `nextOffset`. Default 0. */
  offset?: number;
  /** The most characters to return, of the text or of the abstract returned in its place, up to the configured limit (`FulltextDeps.maxChars`). */
  maxChars?: number;
}

export interface FulltextOutput {
  id: string;
  doi?: string;
  source: FulltextSource;
  /**
   * Extracted full text (markdown) or, on the fallback path, the abstract. Absent if nothing was available.
   * With source "chinarxiv" it is a machine translation (see `warning`).
   */
  fulltext?: string;
  format: "markdown" | "pdf";
  /**
   * True if the text goes on past the part returned; `nextOffset` says where. On the abstract fallback (source "none"),
   * true when `maxChars` cut the abstract, which is never paged: there is no `nextOffset`, and `literature_fetch` returns it whole.
   */
  truncated: boolean;
  /**
   * Length of the whole full text, of which `fulltext` is the part from the requested offset; on the abstract fallback,
   * the length of the whole abstract. Absent when no text is returned.
   */
  totalChars?: number;
  /** Set when `truncated`, except on the abstract fallback: pass it as `offset` to read on. */
  nextOffset?: number;
  /**
   * What to know before relying on `fulltext`, in this order. First, when a record of the article is known
   * (cached from a search or fetch, or looked up on the way) and carries the flag: "RETRACTED" (flag `retracted`,
   * with the linked notice's id when the record has it), "NOTICE" (the record is a notice about another paper) or
   * "EXPRESSION OF CONCERN" (flag `expression-of-concern`). It is set whether or not the text was retrieved, and
   * read from the records at each call, so a retraction recorded after a text was cached is reported with it;
   * from a record that doesn't carry the flag, or none, nothing is said, except that the record of a DOI that no record of
   * the id confirms, if it couldn't be read in time, is said not to have been. Then, when the full text couldn't be
   * retrieved: what each location answered, or that it wasn't tried (a record without a DOI skips Unpaywall and the
   * publisher's site), and what to do. Also, though the text was retrieved, when it is a
   * machine translation (source "chinarxiv"): it says so and points to the original, as the `machine-translated`
   * flag does for a search result. Absent when none applies (an English original of a record without a flag).
   */
  warning?: string;
}

/** What the cache stores for a resolved full text. The stored text is never truncated. */
export interface FulltextData {
  source: string;
  fulltext: string;
  format: "markdown" | "pdf";
  /** Unix epoch millis when this was resolved. Used to expire stale entries (URLs rot). */
  fetchedAt: number;
  /** The DOI the text belongs to, as far as its source says: the DOI Unpaywall was asked for, or the DOI of the record of the PMCID Europe PMC's text was fetched by. Absent when that record has none. */
  doi?: string;
}
