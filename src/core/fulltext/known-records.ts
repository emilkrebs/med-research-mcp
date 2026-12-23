/** What one call knows of the records of the article it is asked for, and the lookups that add to it. */

import type { Cache } from "../cache.js";
import { isPmid, normalizeDoi } from "../ids.js";
import type { NcbiClient } from "../pubmed.js";
import type { Article } from "../types.js";
import type { ArticleId } from "./article-id.js";
import type { AdapterFor } from "./deps.js";
import { cachedRecords, lookUpByDoi, lookUpRecord, lookUpSummary } from "./record-lookups.js";

/** What efetch returns for a PMID (see NcbiClient.efetch). */
type Efetched = Awaited<ReturnType<NcbiClient["efetch"]>> extends Map<string, infer D> ? D : never;

/**
 * The summary with what efetch adds, as pubmed.ts applies it (`applyEfetch` in ncbi/efetch.ts): efetch is the only source of the correction links (a
 * retraction notice's id, an expression of concern), MeSH and trial registrations, and is at least as fresh as a summary,
 * so its values replace the summary's.
 */
function withEfetch(article: Article, data: Efetched): Article {
  const { meshHeadings: _mesh, corrections: _corrections, registrations: _registrations, ...rest } = article;
  return {
    ...rest,
    ...(data.publicationTypes?.length ? { publicationTypes: data.publicationTypes } : {}),
    ...(data.meshHeadings?.length ? { meshHeadings: data.meshHeadings } : {}),
    ...(data.corrections?.length ? { corrections: data.corrections } : {}),
    ...(data.registrations?.length ? { registrations: data.registrations } : {}),
  };
}

/**
 * The records of one call: `article` is the summary used to resolve the id; `idRecord` the id's own, whose DOI is the one a
 * text fetched by the id's PMCID belongs to; `looked` the records of the id fetched on the way, so that a cache that
 * stores nothing doesn't hide them from the warning; `byDoi` the records looked up by the DOI given. Each lookup is made
 * once, when first needed.
 */
export class KnownRecords {
  /** The summary used to resolve the id (see `FulltextCall`), or null when there was none. */
  article: Article | null = null;
  /** Whether Europe PMC has answered the lookup of the DOI's record, with a record or with none. */
  doiAnswered = false;
  private idRecord: Article | undefined;
  private readonly looked: Article[] = [];
  private readonly byDoi: Article[] = [];
  private recordLookup: Promise<Article | undefined> | undefined;
  private doiLookup: Promise<Article | undefined> | undefined;
  private abstractLookup: Promise<string | undefined> | undefined;

  constructor(
    private readonly ids: ArticleId,
    private readonly inputDoi: string | undefined,
    private readonly cache: Cache,
    private readonly client: NcbiClient,
    private readonly adapterFor: AdapterFor,
  ) {}

  /**
   * The record of an id PubMed doesn't know, from the database that holds it; of a PMID, PubMed's esummary, which is read
   * before the call resolves; of an id of no shape that arrives with a DOI, the record of that DOI (Europe PMC's).
   */
  record(): Promise<Article | undefined> {
    const { id, recordId, chinarxivId, chinarxivCorpus } = this.ids;
    return (this.recordLookup ??= recordId
      ? (isPmid(id) ? lookUpSummary(id, this.cache, this.client) : lookUpRecord(recordId, chinarxivCorpus, this.cache, this.adapterFor)).then((found) => {
          // ChinaRxiv's is passed to the warning where it is read: its text may be served in parts.
          if (found && !chinarxivId) this.looked.push(found);
          this.idRecord ??= found;
          return found;
        })
      : this.recordOfDoi(this.inputDoi!));
  }

  /** The record of a DOI that no record of an id confirms, from Europe PMC. */
  recordOfDoi(doi: string): Promise<Article | undefined> {
    return (this.doiLookup ??= lookUpByDoi(doi, this.cache, this.adapterFor).then((found) => {
      if (found) this.byDoi.push(found);
      // Europe PMC's answer that it has no record (null) is an answer; a request that failed or hasn't come is none.
      if (found !== undefined) this.doiAnswered = true;
      return found ?? undefined;
    }));
  }

  /** Whether no record of the id is in the cache. */
  noneCachedOfId(): boolean {
    return cachedRecords(this.cache, this.ids.recordId).length === 0;
  }

  /** Whether no record of the DOI is in the cache. */
  noneCachedOfDoi(doi: string): boolean {
    return cachedRecords(this.cache, undefined, doi).length === 0;
  }

  /** Every record known of the id: the summary that resolved it, those looked up on the way, those cached. */
  ofId(): (Article | null)[] {
    return [this.article, ...this.looked, ...cachedRecords(this.cache, this.ids.recordId)];
  }

  /** Every record known of the DOI: those looked up by it, those cached. */
  ofDoi(doi: string | undefined): Article[] {
    return [...this.byDoi, ...cachedRecords(this.cache, undefined, doi)];
  }

  /** The id's record as far as the call has read it: what resolved it, else what a lookup found. */
  read(): Article | undefined {
    return this.article ?? this.idRecord;
  }

  /** The DOI of the id's own record, which is the one a text fetched by the id's PMCID belongs to. */
  ownDoi(): string | undefined {
    return [this.article, this.idRecord, ...cachedRecords(this.cache, this.ids.recordId)].map((r) => normalizeDoi(r?.doi)).find(Boolean);
  }

  /** The abstract: the landing-page check needs it, and the fallback returns it. Looked up once, when first needed. */
  abstract(): Promise<string | undefined> {
    return (this.abstractLookup ??= this.resolveAbstract(this.article));
  }

  /**
   * The abstract of the id, from the cache, the summary, another database's record, or PubMed's efetch. Efetch also
   * names the record's publication types and correction links: the record they complete is learned, which the
   * warning reads, and the summary is cached with them under the bare PMID, where search and fetch keep theirs.
   */
  private async resolveAbstract(article: Article | null): Promise<string | undefined> {
    const { id } = this.ids;
    // Abstracts are kept under PMIDs only (see pointerKey, which shares their store): any other id is no key to read.
    const cached = isPmid(id) ? this.cache.getAbstract(id) : null;
    if (cached) return cached;
    if (article?.abstract) return article.abstract;
    // PubMed's efetch knows only PMIDs. Any other id is a record of another database, asked there.
    if (!isPmid(id)) return (await this.record())?.abstract;
    try {
      const data = (await this.client.efetch([id])).get(id);
      if (data) {
        // Without a summary (a DOI was given with the PMID) the record is only what efetch says of it, and isn't cached.
        // Nor is a record of Europe PMC's, which the bare PMID's summary, served by search and fetch as PubMed's, must not hold.
        const completed = withEfetch(article ?? { id, title: "", authors: [], journal: "", pubDate: "", publicationTypes: [] }, data);
        if (article && (article.database ?? "pubmed") === "pubmed") this.cache.setSummary(id, completed);
        this.looked.push(completed);
      }
      const abstract = data?.abstract;
      if (abstract) {
        this.cache.setAbstract(id, abstract);
        return abstract;
      }
    } catch {
      /* best-effort — the fallback is allowed to have no text at all */
    }
    return undefined;
  }
}
