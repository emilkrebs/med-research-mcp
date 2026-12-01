/** One call of `fetchFulltext`: its state, and its steps in the order they run. */

import type { Cache } from "../cache.js";
import { errors, isMedResearchError } from "../errors.js";
import { isPmid, normalizeDoi } from "../ids.js";
import type { NcbiClient } from "../pubmed.js";
import type { Article, FulltextInput, FulltextOutput } from "../types.js";
import { UnpaywallClient } from "../unpaywall.js";
import type { UnpaywallLookup } from "../unpaywall.js";
import { envSetting } from "../version.js";
import { type ArticleId, asEuropePmcId } from "./article-id.js";
import { MIN_FULLTEXT_CHARS } from "./article-page.js";
import { fulltextCacheKey, pointerKey } from "./cache-keys.js";
import type { AdapterFor, FulltextDeps } from "./deps.js";
import { type Extracted, type Extraction, extractionOf, extractText } from "./extract.js";
import { noneResult, fallbackWarning } from "./fallback.js";
import { checkInput } from "./input.js";
import { KnownRecords } from "./known-records.js";
import { part } from "./paging.js";
import { defaultAdapter, esummaryOf, findRecord, firstCachedRecord } from "./record-lookups.js";
import { type Reading, Readings } from "./readings.js";
import { doiUrl, europePmcFullTextUrl, openAccessUrls, proxyUrl, safeLookup } from "./routes.js";
import { type CachedSource, isCachedSource, isDoiRoute, type Miss, type Source, type UrlSource } from "./sources.js";
import { standingNote, standingWarning, UNCHECKED_NOTE } from "./standing.js";
import { STANDING_WAIT_MS, within } from "./standing-wait.js";
import { abstractNotes, joinNotes, translationNote } from "./warning.js";

/** What ChinaRxiv's failed answer (an error code of its adapter's `fetchText`) means for the warning: rate-limited, 404, or none. */
function chinarxivMiss(code: string | undefined): Miss {
  if (code === "RATE_LIMIT") return { source: "chinarxiv", kind: "status", status: 429, host: "chinarxiv.org" };
  if (code === "NOT_FOUND") return { source: "chinarxiv", kind: "status", status: 404, host: "chinarxiv.org" };
  return { source: "chinarxiv", kind: "unreachable" };
}

/**
 * The state of one call, and the steps that run in turn (see `run`): each either answers the call or leaves what it
 * learned here for the next. Nothing outlives the call but what is written to the cache and the readings (see
 * {@link Readings}).
 */
export class FulltextCall {
  private readonly id: string;
  private readonly ids: ArticleId;
  private readonly inputDoi: string | undefined;
  private readonly givenDoi: string | undefined;
  private readonly offset: number;
  private readonly maxChars: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly proxyPrefix: string | undefined;
  private readonly adapterFor: AdapterFor;
  private readonly tools: Extraction;
  private readonly records: KnownRecords;
  private readonly readings: Readings;

  /** The DOI the text is looked for by: given, or the record's. */
  private doi: string | undefined;
  /**
   * Whether the DOI given is not known to be the id's own: the id's record has no DOI to confirm it with, it couldn't
   * be read in time, there is no such record (a PMID that PubMed has none of, an id of none of the shapes above, a
   * ChinaRxiv id). A text fetched by that DOI is that DOI's, and the id's record has nothing to say of it; the DOI's
   * record speaks for it, and beside the id's on the abstract fallback (see `standingOf`).
   */
  private doiUnconfirmed: boolean;
  /** What Europe PMC's full-text API is asked by: the id if it is a PMCID or preprint id, else the PMCID of the id's record. */
  private pmcid: string | undefined;
  /** The wait for Europe PMC's record of the id, started beside the call's first request (see `startStandingLookup`). */
  private standingLookup: Promise<unknown> | undefined;
  /** The wait for Europe PMC's record of the DOI (see `doiStandingLookup`). */
  private doiStanding: Promise<unknown> | undefined;
  /** What each location that yielded no text answered, for the fallback warning. */
  private readonly misses: Miss[] = [];
  /** The URLs already fetched, so that no route repeats one. */
  private readonly tried = new Set<string>();
  private unpaywall: UnpaywallClient | undefined;
  private unpaywallAnswer: UnpaywallLookup | undefined;

  constructor(
    input: FulltextInput,
    private readonly cache: Cache,
    private readonly client: NcbiClient,
    private readonly deps: FulltextDeps,
  ) {
    const checked = checkInput(input, deps.maxChars);
    this.ids = checked.ids;
    this.id = checked.ids.id;
    this.inputDoi = checked.inputDoi;
    this.givenDoi = checked.givenDoi;
    this.offset = checked.offset;
    this.maxChars = checked.maxChars;
    this.now = deps.now ?? Date.now;
    this.proxyPrefix = deps.proxyPrefix === undefined ? envSetting("MED_RESEARCH_PROXY_PREFIX") : deps.proxyPrefix.trim() || undefined;
    this.adapterFor = deps.adapter ?? defaultAdapter;
    this.tools = extractionOf(deps);
    this.records = new KnownRecords(this.ids, this.inputDoi, cache, client, this.adapterFor);
    this.readings = new Readings(cache, this.ids.chinarxivId, this.proxyPrefix);
    this.doiUnconfirmed = Boolean(this.inputDoi);
    this.startedAt = this.now();
  }

  /**
   * The steps, in order. Each that can answer the call returns, and the call goes no further; the ones that can't only
   * leave what they learned: the article's record, its DOI and PMCID.
   *
   * A step is awaited only where it has something to wait for. An await with nothing to wait for still gives up the
   * turn, and the lookups the call has already started would run ahead of the step that follows it: the order in which
   * the call's requests and cache reads are issued is part of its behaviour.
   */
  async run(): Promise<FulltextOutput> {
    this.startStandingLookup();

    // 1. What the id stands for: its record, the DOI and the PMCID (see "Resolving the id").
    this.records.article = this.cachedArticle();
    if (this.needsRecord()) {
      const stillCached = await this.readRecord();
      if (stillCached) return stillCached;
    }
    this.confirmDoi();
    if (this.needsRecordOfOtherId()) await this.takeRecordOfOtherId();
    this.pmcid = this.ids.europePmcId ?? (this.records.article?.pmcid ? asEuropePmcId(this.records.article.pmcid) : undefined);

    // No DOI, PMCID or ChinaRxiv id → nothing to hand to a text or OA lookup. Degrade to the abstract.
    if (!this.doi && !this.pmcid && !this.ids.chinarxivId) return this.abstractOnly();

    // 2. A text being read in parts, then a cached one (see "A text being read, or a cached one").
    const reading = this.readingToContinue();
    if (reading) return this.serve(reading, reading.source, reading.doi);
    const kept = (await this.keptText("europepmc")) ?? (this.pmcid && this.offset === 0 ? undefined : await this.keptText("unpaywall"));
    if (kept) return kept;

    // 3. Each source in turn; the first that yields a full text wins.
    if (this.ids.chinarxivId) {
      const translation = await this.fromChinarxiv();
      if (translation) return translation;
    }
    if (this.pmcid) {
      const fromEuropePmc = await this.attempt("europepmc", [europePmcFullTextUrl(this.pmcid)]);
      if (fromEuropePmc) return fromEuropePmc;
    }
    const fromDoi = await this.fromDoiRoutes();
    if (fromDoi) return fromDoi;

    // 4. Nothing resolved: the abstract, with what each location answered.
    return this.fallback();
  }

  // ─── What the records say about the article's standing ──────────

  /** `promise`'s value, but waiting for it no longer than STANDING_WAIT_MS from the start of the call. */
  private standingWait<T>(promise: Promise<T>): Promise<T | undefined> {
    return within(Math.max(0, STANDING_WAIT_MS - (this.now() - this.startedAt)), promise);
  }

  /**
   * A PMCID or preprint id whose record no cache holds and which the text's own request doesn't return: asked for beside
   * that request, so that the warning can open with the article's standing. A PMCID alone never finds a record a search
   * cached under its PMID, so a retracted paper's text would be returned with nothing to say so. The text waits for the
   * record at most STANDING_WAIT_MS from here (the record is usually there within the first half second, long before
   * the text), and a lookup that fails or is late is left out: it goes on, and its record is kept for the next call.
   * Not for the later parts of a text, which the first call's lookup has served.
   */
  private startStandingLookup(): void {
    if (this.ids.europePmcId && this.offset === 0 && this.records.noneCachedOfId()) {
      this.standingLookup = within(STANDING_WAIT_MS, this.records.record());
    }
  }

  /**
   * The same for a DOI that is not known to be the id's own (see `doiUnconfirmed`): the record of the DOI, from Europe
   * PMC, is what a text of the DOI is flagged by. Started once, when such a text is about to be read or fetched, and
   * waited for there at most STANDING_WAIT_MS from when it starts, not from the start of the call: the wait for the id's
   * record, which this follows when that was late, would otherwise have used up the time this lookup needs.
   */
  private doiStandingLookup(): Promise<unknown> | undefined {
    const doi = this.doi;
    if (!this.doiUnconfirmed || !doi || this.offset > 0) return undefined;
    return (this.doiStanding ??= this.records.noneCachedOfDoi(doi) ? within(STANDING_WAIT_MS, this.records.recordOfDoi(doi)) : undefined);
  }

  /**
   * Waits for the lookups the warning's standing is read from before a text is served: the id's record, and the DOI's for
   * a text of the DOI (a `source` that is a DOI route) or for the abstract (no `source`), which the routes of the DOI led to.
   */
  private async awaitStandingLookups(source?: Source): Promise<void> {
    await this.standingLookup;
    if (source === undefined || isDoiRoute(source)) await this.doiStandingLookup();
  }

  /** The warning's first words, from the records known now (see {@link standingWarning}). `more` are records read by the caller. */
  private standingOf(source: Source | undefined, ...more: (Article | undefined)[]): string | undefined {
    return standingWarning(
      {
        id: this.id,
        idNamesRecord: this.ids.recordId !== undefined,
        ofId: this.records.ofId(),
        ofDoi: this.records.ofDoi(this.doi),
        doi: this.doi,
        doiUnconfirmed: this.doiUnconfirmed,
        doiAnswered: this.records.doiAnswered,
        offset: this.offset,
      },
      source,
      more,
    );
  }

  // ─── 1. Resolving the id ────────────────────────────────────────
  //
  // Resolve what the id stands for. The record of an id gives its DOI and PMCID, so it is read first, from the cache
  // or its database: for a PMID esummary, for the others the record Europe PMC holds. A DOI given with such an id is
  // checked against it, waiting for the record at most STANDING_WAIT_MS; where it can't be read in time the DOI given is
  // all there is (a failed request is no error then), and nothing is mislabelled by that: a text is cached under the
  // source it was fetched from, and the id's record doesn't speak for it (see `doiUnconfirmed`). Without a DOI a PMID
  // has nothing else to go on, and a failed request is an error of the call, unless a text of the PMID is still cached.

  /** The record of the id that the cache holds, if it does. */
  private cachedArticle(): Article | null {
    const { recordId } = this.ids;
    return recordId ? firstCachedRecord(this.cache, recordId) : null;
  }

  /** Whether the cache had no record of an id that has one, and the call is to ask for it: for a DOI given, or for a PMID alone. */
  private needsRecord(): boolean {
    return !this.records.article && this.ids.checkable && (Boolean(this.inputDoi) || isPmid(this.ids.id));
  }

  /** Asks for the record the cache lacked (see `needsRecord`). Returns the text of a PMID that is still cached when its record can't be read. */
  private async readRecord(): Promise<FulltextOutput | undefined> {
    if (this.inputDoi) {
      this.records.article = (await this.standingWait(this.records.record())) ?? null;
      return undefined;
    }
    try {
      this.records.article = (await esummaryOf(this.ids.id, this.cache, this.client)) ?? null;
    } catch (err) {
      const pointed = this.pointedText();
      if (pointed) return pointed;
      throw err;
    }
    return undefined;
  }

  /** The DOI given must be the id's record's, and is what the text is looked for by; else the record's DOI is. */
  private confirmDoi(): void {
    const { id, checkable } = this.ids;
    const { article } = this.records;
    const recordDoi = checkable ? normalizeDoi(article?.doi) : undefined;
    if (this.inputDoi && recordDoi && this.inputDoi.toLowerCase() !== recordDoi.toLowerCase()) {
      throw errors.invalidInput(
        `The doi ${this.inputDoi} is not the DOI of ${isPmid(id) ? "PMID " : ""}${id}: its record has ${recordDoi}. Leave out doi, which is read from the record, or pass ${recordDoi}.`,
      );
    }
    this.doiUnconfirmed = Boolean(this.inputDoi) && !recordDoi;
    this.doi = this.inputDoi ?? normalizeDoi(article?.doi);
  }

  /** Whether the id is one of Europe PMC's other sources, with nothing but its record to say what it is. */
  private needsRecordOfOtherId(): boolean {
    return Boolean(this.ids.otherId) && !this.records.article && !this.doi;
  }

  /**
   * An id of Europe PMC's other sources, given without a DOI, is what Europe PMC's record of it makes it: the abstract,
   * and a DOI when the record has one (a PMCID, as for a preprint, too). No record, nothing to go by.
   */
  private async takeRecordOfOtherId(): Promise<void> {
    const article = (await this.records.record()) ?? null;
    this.records.article = article;
    if (!article) throw this.givenDoi ? errors.notADoi(this.givenDoi) : errors.noDoi(this.id, true);
    this.doi = normalizeDoi(article.doi);
  }

  /**
   * The text of a PMID that an earlier call served, found through the entry kept for the PMID (see `pointerKey`): what
   * a call falls back to when the record can't be read, so that a text still cached is served while PubMed is down.
   */
  private pointedText(): FulltextOutput | undefined {
    const pointer = this.cache.getAbstract(pointerKey(this.id));
    const target = pointer?.startsWith("source:") ? this.cache.getFulltext(pointer) : null;
    if (!pointer || !target || !pointer.startsWith(`source:${target.source}:`) || !isCachedSource(target.source)) return undefined;
    // The record is what the warning is read from, and there is none: say that the standing wasn't checked.
    return this.serve({ ...target, warning: UNCHECKED_NOTE }, target.source, target.doi);
  }

  /** No DOI, PMCID or ChinaRxiv id: the abstract, if the id has a record. */
  private async abstractOnly(): Promise<FulltextOutput> {
    const { article } = this.records;
    if (!article) throw errors.notFound(this.id);
    const text = await this.records.abstract();
    // The record's url is all there is to go on for an id without a DOI (a patent's page, a Bookshelf book's).
    const reason = isPmid(this.id)
      ? "Could not resolve a DOI for this id, so no full-text source could be tried."
      : `Europe PMC's record for this id has no DOI, so no full-text source could be tried.${article.url ? ` A browser may open ${article.url}.` : ""}`;
    return noneResult({
      id: this.id,
      doi: undefined,
      abstract: text,
      offset: this.offset,
      maxChars: this.maxChars,
      reason,
      standing: this.standingOf(undefined),
    });
  }

  // ─── 2. A text being read, or a cached one ──────────────────────
  //
  // A text being read in parts, then a cached one: either holds the whole text, so every part is cheap. The cache
  // is read for the sources this call fetches from, in the order it tries them (see `run`). From the start of a text, an
  // Unpaywall copy is not read before Europe PMC has been tried, where the id has a PMCID (see `fromDoiRoutes`): as on a cold
  // cache, Europe PMC's text is the one returned, so the same paper doesn't read differently depending on what an
  // earlier call kept. A later part reads every source kept before it goes to the network, since the part must come
  // from the text the first came from, and Europe PMC, which failed then, may answer now (or the record, which couldn't
  // be read then, can now).

  /**
   * What a text fetched by the id's PMCID or by the DOI is kept under: the PMCID for Europe PMC's API, the DOI for
   * Unpaywall's copies. The proxy and direct routes (and ChinaRxiv's text) are never cached, so they have none.
   */
  private cacheKeyOf(source: CachedSource): string | undefined {
    const ref = source === "europepmc" ? this.pmcid : this.doi;
    return ref ? fulltextCacheKey(source, ref) : undefined;
  }

  /**
   * The DOI a text of `source` belongs to. Europe PMC's text is the PMCID's, so it belongs to the DOI of the record of that
   * PMCID, not to one a caller gave; any other source's is the DOI it was fetched for.
   */
  private labelFor(source: Source): string | undefined {
    return source === "europepmc" ? this.records.ownDoi() : this.doi;
  }

  /**
   * Leaves an entry for a PMID that names the key its text is kept under (see `pointerKey`), so that the text can be
   * found again without the PMID's record. Only for a source the PMID's own record gave: not a DOI that was given and
   * couldn't be confirmed.
   */
  private point(key: string, source: CachedSource): void {
    if (!isPmid(this.id) || (isDoiRoute(source) && this.doiUnconfirmed)) return;
    if (this.cache.getAbstract(pointerKey(this.id)) !== key) this.cache.setAbstract(pointerKey(this.id), key);
  }

  /** Keeps `text`, labelled with the DOI it belongs to, under the key of its source, and points to it from the PMID. */
  private cacheText(source: CachedSource, text: Extracted, label: string | undefined): void {
    const key = this.cacheKeyOf(source);
    if (!key) return;
    this.cache.setFulltext(key, { source, fulltext: text.fulltext, format: text.format, fetchedAt: this.now(), ...(label ? { doi: label } : {}) });
    this.point(key, source);
  }

  /** The text kept for the source this call would fetch from, served; undefined when there is none. */
  private async keptText(source: CachedSource): Promise<FulltextOutput | undefined> {
    const key = this.cacheKeyOf(source);
    const cached = key ? this.cache.getFulltext(key) : null;
    // Only a text of the source it is kept for counts: a proxy or direct text, which 0.5.0 also cached, is never served.
    if (!key || !cached || cached.source !== source) return undefined;
    await this.awaitStandingLookups(source);
    this.point(key, source);
    return this.serve(cached, source, cached.doi ?? this.labelFor(source));
  }

  /** The text being read in parts that a later part (offset above 0) continues, if there is one. */
  private readingToContinue(): Reading | undefined {
    return this.offset > 0 ? this.readings.current(this.doi) : undefined;
  }

  /** Returns `text` as the part asked for, labelled with the DOI it belongs to. */
  private serve(text: Extracted, source: Source, label: string | undefined): FulltextOutput {
    // The standing is read from the records at every call, never stored with a text: a text cached for 30 days
    // is served with the warning of a retraction recorded after it was cached.
    const warning = joinNotes(this.standingOf(source), text.warning);
    const out: FulltextOutput = {
      id: this.id,
      ...(label ? { doi: label } : {}),
      source,
      ...part(text.fulltext, this.offset, this.maxChars),
      format: text.format,
      ...(warning ? { warning } : {}),
    };
    this.readings.served(this.doi, { ...text, source, doi: label }, out.truncated);
    return out;
  }

  // ─── 3. Trying each source's URLs in order ──────────────────────

  /** Fetch each of a source's URLs in turn; the first that yields a full text wins. */
  private async attempt(source: UrlSource, urls: string[]): Promise<FulltextOutput | undefined> {
    for (const url of urls) {
      if (this.tried.has(url)) continue;
      this.tried.add(url);
      const got = await extractText(url, source, this.tools, () => this.records.abstract());
      if ("kind" in got) {
        this.misses.push(got);
        continue;
      }
      await this.awaitStandingLookups(source);
      const label = this.labelFor(source);
      // Only open-access texts are cached, under the source they came from (see fulltextCacheKey), and with the DOI they
      // belong to. A proxy or direct text may be licensed to this user alone, and the cache can outlive the session or
      // serve other callers.
      if (isCachedSource(source)) this.cacheText(source, got, label);
      return this.serve(got, source, label);
    }
    return undefined;
  }

  /**
   * ChinaRxiv's API holds the text of a ChinaXiv or RussiaRxiv record, as a machine translation. The request
   * goes to the adapter's own host with its headers and rate limit; the id has been checked against CHINARXIV_ID.
   */
  private async fromChinarxiv(): Promise<FulltextOutput | undefined> {
    const { chinarxivId, chinarxivCorpus } = this.ids;
    if (!chinarxivId || !chinarxivCorpus) return undefined;
    const source = "chinarxiv";
    try {
      const adapter = await this.adapterFor(chinarxivCorpus);
      const text = (await adapter?.fetchText?.(chinarxivId)) ?? "";
      if (text.length >= MIN_FULLTEXT_CHARS) {
        // In the text's own warning, which every part carries: a ChinaRxiv text is read in parts from memory.
        const found = await this.records.record();
        const note = joinNotes(standingNote([found]), translationNote(found));
        // Labelled with the DOI of ChinaRxiv's own record, if it has one, never the caller's: the text is a translation of
        // that record, and a part read later from memory carries the label too.
        return this.serve({ fulltext: text, format: "markdown", ...(note ? { warning: note } : {}) }, source, normalizeDoi(found?.doi));
      }
      this.misses.push({ source, kind: "no-text" });
    } catch (err) {
      // ChinaRxiv answered 404: it has no record of the id (see ChinaRxivApiAdapter.fetchText). Without a DOI there is nothing
      // else to try, so that is NOT_FOUND; with one, the DOI routes may still have the text, and the warning says 404.
      const code = isMedResearchError(err) ? err.code : undefined;
      if (code === "NOT_FOUND" && !this.doi) throw err;
      this.misses.push(chinarxivMiss(code));
    }
    return undefined;
  }

  /** The Unpaywall client, made when first needed. */
  private unpaywallClient(): UnpaywallClient {
    return (this.unpaywall ??= this.deps.unpaywall ?? new UnpaywallClient({ tool: this.client.tool }));
  }

  /** Unpaywall's open-access copies of the DOI, then the proxy, then doi.org. */
  private async fromDoiRoutes(): Promise<FulltextOutput | undefined> {
    // An id without a DOI is a PMCID or preprint id here (or a ChinaRxiv one): the record may carry the DOI the
    // caller didn't have, which opens the Unpaywall and direct routes (a preprint's copy at medRxiv, say).
    if (!this.doi && !isPmid(this.id)) this.doi = normalizeDoi((await this.records.record())?.doi);
    // Europe PMC has been tried: an Unpaywall copy kept for the DOI, which was not read before, is served now.
    if (this.pmcid) {
      const keptCopy = await this.keptText("unpaywall");
      if (keptCopy) return keptCopy;
    }
    const unpaywall = this.unpaywallClient();
    const doi = this.doi;
    if (!doi) return undefined;
    // Beside the lookup and the page requests, so that a text of a DOI no record confirms is flagged by the DOI's own.
    void this.doiStandingLookup();
    const answer = (this.unpaywallAnswer = await safeLookup(unpaywall, doi));
    const urls = answer.status === "found" ? openAccessUrls(answer.result.urls) : [];
    return (
      (await this.attempt("unpaywall", urls)) ??
      (this.proxyPrefix ? await this.attempt("proxy", [proxyUrl(this.proxyPrefix, doi)]) : undefined) ??
      (await this.attempt("direct", [doiUrl(doi)]))
    );
  }

  // ─── 4. The fallback ────────────────────────────────────────────

  /** Nothing resolved. Return the abstract with what each location answered. */
  private async fallback(): Promise<FulltextOutput> {
    const { id, chinarxivId } = this.ids;
    const doi = this.doi;
    let text = await this.records.abstract();
    const chinarxivRecord = chinarxivId ? await this.records.record() : undefined;
    await this.awaitStandingLookups();
    const doiUnknown = this.misses.some((m) => m.source === "direct" && m.kind === "status" && (m.status === 404 || m.status === 410) && m.host === "doi.org");
    if (doi && doiUnknown && !text) throw errors.doiNotFound(doi);
    const retried = await this.retryEuropePmcRecord();
    text ??= retried?.abstract;
    return noneResult({
      id,
      doi,
      abstract: text,
      offset: this.offset,
      maxChars: this.maxChars,
      reason: fallbackWarning({
        doi,
        pmcid: this.pmcid,
        // Whether the id's record was read when the routes were chosen: without one, no DOI was known to try, which is not the
        // record having none. (`retried`, read later, doesn't count: its DOI, if it has one, opened no route.)
        recordRead: Boolean(this.records.read()),
        // None for a PMID (esummary carries no url, and a cached Europe PMC record of it would make the warning depend on the cache)
        // or a ChinaRxiv id (its record's url is the page that has just had no text; the translation note names the original).
        url: isPmid(id) || chinarxivId ? undefined : this.records.read()?.url,
        unpaywall: this.unpaywallAnswer,
        unpaywallSharedContact: this.unpaywallClient().sharedContact,
        proxyConfigured: Boolean(this.proxyPrefix),
        misses: this.misses,
        abstractNotes: chinarxivId && text ? abstractNotes(chinarxivRecord) : [],
      }),
      standing: this.standingOf(undefined, chinarxivRecord, retried),
    });
  }

  /**
   * A PMCID or preprint id that no route found text for, and of which Europe PMC answers a lookup of the record with none,
   * names no article: not an outage, nor a paywall. How the full-text request failed says nothing either way: on 2026-11-27
   * Europe PMC answered it HTTP 500, after 4 to 27 s, both for PMC999999999, which doesn't exist, and for PMC6181682, which
   * does and has no open-access text. Only the record tells them apart, and a real one gets its abstract. A lookup that
   * failed is no answer about the id, and a DOI given is left to the routes above. The lookup is made again where the one
   * beside the text came back empty, which may have failed (see findRecord): a record it finds serves the abstract and the
   * standing, though not the DOI routes, which have run. A record the resolution above already holds (read from the cache,
   * or by the lookup that checks a DOI) is an answer too: the id names an article, and there is nothing to ask again.
   */
  private async retryEuropePmcRecord(): Promise<Article | undefined> {
    const { europePmcId } = this.ids;
    if (!europePmcId || this.doi || this.records.article || (await this.records.record())) return undefined;
    const again = await findRecord(europePmcId, this.cache, this.adapterFor);
    if (again === null) throw errors.notFound(this.id, "Europe PMC");
    return again;
  }
}
