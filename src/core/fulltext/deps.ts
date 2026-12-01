/** The injectable seams of `fetchFulltext`, and the types of what they take and return. */

import type { DatabaseAdapter } from "../adapters/types.js";
import type { Cache } from "../cache.js";
import type { Article } from "../types.js";
import type { UnpaywallClient } from "../unpaywall.js";

/** A resource fetched from an arbitrary URL. Either `text` (HTML) or `bytes` (PDF) is set. */
export interface FetchedResource {
  ok: boolean;
  status: number;
  contentType: string;
  /** URL after redirects — used as the base for relative links during HTML extraction. */
  finalUrl: string;
  text?: string;
  bytes?: Uint8Array;
}

/**
 * What `fetchFulltext` asks of the adapter of a database whose ids PubMed doesn't know: a record by id,
 * and from ChinaRxiv's the complete record and the translated text.
 */
export type RecordSource = Pick<DatabaseAdapter, "fetch" | "fetchFull"> & {
  /**
   * The record of an id: null when the database answers that it has none, and a throw when the request fails, which
   * `fetch` can't tell (it returns no record for either). Without it, an id nothing found is never reported NOT_FOUND.
   */
  find?(id: string, cache: Cache): Promise<Article | null>;
  /** The text of a record, or null when there is none; throws NOT_FOUND when the database has no such record, and when the request fails. */
  fetchText?(id: string): Promise<string | null>;
  /** The record that holds a DOI, or null when there is none; throws when the request fails. */
  fetchByDoi?(doi: string): Promise<Article | null>;
};

/** The databases whose records `fetchFulltext` reads for an id PubMed doesn't know, and for a DOI (Europe PMC's). */
export type RecordDatabase = "europepmc" | "chinaxiv" | "russiarxiv";

/** Injectable seams. Defaults hit the network and load the extraction libraries. */
export interface FulltextDeps {
  /** Unpaywall client. Defaults to one configured from env, for the NCBI client's `tool`. */
  unpaywall?: UnpaywallClient;
  /**
   * The adapter holding the records of a database, for an id that isn't a PMID: the abstract, the DOI
   * Europe PMC has for a preprint, and ChinaRxiv's translated text; from Europe PMC's, also the record of a DOI
   * given with an id that names none, for its standing. Defaults to the registry's, so a
   * search's records, which the adapters keep in memory and in the cache, are found without a request.
   * Returns undefined for a database it has no adapter for.
   */
  adapter?: (database: RecordDatabase) => RecordSource | undefined | Promise<RecordSource | undefined>;
  /** Fetch a URL, classifying the body as HTML text or PDF bytes. */
  fetchUrl?: (url: string, timeoutMs: number) => Promise<FetchedResource>;
  /** Reduce an HTML document to the article body and convert it to markdown. */
  htmlToMarkdown?: (html: string, url: string) => Promise<string>;
  /** Convert a JATS XML article (Europe PMC's full-text API) to markdown. */
  jatsToMarkdown?: (xml: string) => Promise<string>;
  /** Extract plain text from a PDF. */
  pdfToText?: (bytes: Uint8Array) => Promise<string>;
  /** Institutional proxy prefix. Defaults to $MED_RESEARCH_PROXY_PREFIX. */
  proxyPrefix?: string;
  /** The most characters returned per call, and the ceiling for `FulltextInput.maxChars`. Defaults to $MED_RESEARCH_FULLTEXT_MAX_CHARS, then 50000. */
  maxChars?: number;
  /** Per-fetch timeout in ms. Default 20000. */
  timeoutMs?: number;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
}

/** What `FulltextDeps.adapter` is, for the code that needs it whichever way it was given. */
export type AdapterFor = NonNullable<FulltextDeps["adapter"]>;
