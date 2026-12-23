import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchFulltext, STANDING_WAIT_MS, type FetchedResource, type FulltextDeps } from "../src/core/fulltext";
import { LRUBackend } from "../src/core/cache";
import type { NcbiClient } from "../src/core/pubmed";
import type { UnpaywallClient } from "../src/core/unpaywall";
import type { Article } from "../src/core/types";

/**
 * A DOI given with an id that no record confirms is flagged by the DOI's own record, whatever the id looks like, also on
 * the abstract fallback (#51); and a fallback for a record without a DOI says that Unpaywall and the publisher's site
 * were not tried, with the record's url when it has one (#41). Every network seam is a stand-in.
 *
 * Where the DOI's record can't be had in time, the warning says that the paper's status wasn't checked instead of saying
 * nothing; where only the DOI's record is flagged and the id names an article of its own, it says whose paper is flagged;
 * and "the record has no DOI" is said only of a record that was read.
 */

const DOI = "10.3389/fneur.2024.1391448";
const DOI_NOTICE = "42707607";
const RETRACTED_START = 'RETRACTED: this record is flagged "retracted" (as in literature_search): do not use its findings as evidence.';
/** Said where the DOI's record, which the warning is flagged by, wasn't read: it came late, or the request failed. */
const unchecked = (doi: string): string => `Europe PMC's record of doi ${doi} couldn't be read in time, so that paper's retraction and correction status wasn't checked.`;
const NO_ID = "99999999";
const PMID = "16060722";
const PMC = "PMC1182327";

/** As Europe PMC's `core` search returns the record of a DOI: the retraction in its types and links. */
const retractedByDoi: Article = {
  id: "38711552",
  title: "RETRACTED: Critical review of the evidence for Vojta Therapy",
  authors: ["Doe J"],
  journal: "Front Neurol",
  pubDate: "2024",
  doi: DOI,
  database: "europepmc",
  publicationTypes: ["Retracted Publication", "Systematic Review", "Journal Article"],
  corrections: [{ type: "RetractionIn", id: DOI_NOTICE }],
  abstract: "The DOI's abstract.",
};
/** A record with no flag: PubMed's or Europe PMC's, with the given id, PMCID and DOI. */
const plain = (id: string, extra: Partial<Article> = {}): Article => ({
  id,
  title: "Why most published research findings are false",
  authors: ["Ioannidis J"],
  journal: "PLoS Med",
  pubDate: "2005",
  publicationTypes: ["Journal Article"],
  abstract: "The record's abstract.",
  ...extra,
});

const strayRequests: string[] = [];
beforeEach(() => {
  strayRequests.length = 0;
  vi.stubGlobal("fetch", async (url: unknown) => {
    strayRequests.push(String(url));
    throw new Error("no network in tests");
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(strayRequests).toEqual([]);
});

/** The NCBI client: esummary answers from `records`, or fails when `down`; efetch has no abstract of its own. */
function pubmed(records: Article[], options: { down?: boolean } = {}) {
  const esummary = vi.fn(async (pmids: string[]) => {
    if (options.down) throw new Error("NCBI is down");
    return new Map(records.filter((r) => pmids.includes(r.id)).map((r) => [r.id, r] as const));
  });
  const efetch = vi.fn(async (pmids: string[]) => new Map([[pmids[0]!, { publicationTypes: [], meshHeadings: [], corrections: [], registrations: [] }]]));
  return { client: { tool: "med-research-mcp", esummary, efetch } as unknown as NcbiClient, esummary };
}

/** Europe PMC's adapter: the record of a DOI from `byDoi`, of an id from `byId`, and nothing else. */
function europePmc(byDoi: Article[] = [], byId: Article[] = []) {
  const fetchByDoi = vi.fn(async (doi: string) => byDoi.find((r) => r.doi?.toLowerCase() === doi.toLowerCase()) ?? null);
  const adapter: FulltextDeps["adapter"] = () => ({
    fetch: async (ids: string[]) => byId.filter((r) => ids.includes(r.id)),
    fetchByDoi,
  });
  return { fetchByDoi, adapter };
}

/** An Unpaywall that has no open-access copy of any DOI. */
function unpaywall() {
  const lookup = vi.fn(async () => ({ status: "none" as const }));
  return { lookup, client: { lookup, sharedContact: false } as unknown as UnpaywallClient };
}

/** Every URL answers HTTP `code`; the full-text API of Europe PMC answers 404 (it has no text), unless `code` is given. */
function answering(code?: number) {
  const fetchUrl = vi.fn(
    async (url: string): Promise<FetchedResource> => ({ ok: false, status: code ?? (url.includes("ebi.ac.uk") ? 404 : 403), contentType: "text/html", finalUrl: url }),
  );
  return fetchUrl;
}
const requested = (fetchUrl: { mock: { calls: unknown[][] } }): string[] => fetchUrl.mock.calls.map(([url]) => String(url));

describe("the DOI's record speaks on the abstract fallback, whatever the id", () => {
  /** The calls of the issue's sequence: the DOI's record is looked up by one call and cached for the next. */
  const deps = (adapter: FulltextDeps["adapter"], fetchUrl = answering(403)): FulltextDeps => ({ unpaywall: unpaywall().client, fetchUrl, proxyPrefix: "", adapter });

  it("opens with RETRACTED for a numeric id that names no record, with the DOI's record already cached by an earlier call", async () => {
    const cache = new LRUBackend();
    const { client, esummary } = pubmed([]);
    const first = europePmc([retractedByDoi]);
    // An id of no recognised shape reads the DOI's record, which is kept...
    const junk = await fetchFulltext({ id: "weird-id-xyz", doi: DOI }, cache, client, deps(first.adapter));
    expect(junk.warning!.startsWith(RETRACTED_START)).toBe(true);
    expect(first.fetchByDoi).toHaveBeenCalledTimes(1);

    // ...so that a call whose Europe PMC can say nothing, and which has no time to wait for it, still has the warning.
    const second = europePmc();
    const out = await fetchFulltext({ id: NO_ID, doi: DOI }, cache, client, deps(second.adapter));
    expect(esummary).toHaveBeenCalledWith([NO_ID]);
    expect(out).toMatchObject({ source: "none", doi: DOI });
    expect(out.warning!.startsWith(`${RETRACTED_START} Linked notice: pubmed ${DOI_NOTICE} (literature_fetch).`)).toBe(true);
    expect(out.warning).toContain("No full text found, and no abstract is available.");
    // The id names an article of its own, which may be another than the DOI's: it is the DOI's paper that is flagged.
    expect(out.warning).toContain(`It is the paper of doi ${DOI} that is flagged; no record of ${NO_ID} confirms that DOI.`);
    expect(junk.warning).not.toContain("that is flagged");
    expect(second.fetchByDoi).not.toHaveBeenCalled();
  });

  it("opens with RETRACTED for the same call on a cache that holds nothing: the DOI's record is looked up beside the routes", async () => {
    const { client } = pubmed([]);
    const { fetchByDoi, adapter } = europePmc([retractedByDoi]);
    const out = await fetchFulltext({ id: NO_ID, doi: DOI }, new LRUBackend(), client, deps(adapter));
    expect(out.source).toBe("none");
    expect(out.warning!.startsWith(`${RETRACTED_START} Linked notice: pubmed ${DOI_NOTICE} (literature_fetch).`)).toBe(true);
    expect(fetchByDoi).toHaveBeenCalledWith(DOI);
  });

  it("does the same for a PMID whose record can't be read, and for a PMCID whose record Europe PMC doesn't have", async () => {
    for (const [id, client] of [
      [PMID, pubmed([], { down: true }).client],
      [PMC, pubmed([]).client],
    ] as const) {
      const out = await fetchFulltext({ id, doi: DOI }, new LRUBackend(), client, deps(europePmc([retractedByDoi]).adapter, answering()));
      expect(out.source, id).toBe("none");
      expect(out.warning!.startsWith(RETRACTED_START), id).toBe(true);
    }
  });

  it("warns by the id's record and the DOI's, for an abstract whose record has no DOI to confirm the DOI given", async () => {
    // The abstract is the PMID's, and the routes that found no text were those of the DOI: each record that is flagged speaks.
    const own: Article = plain(PMID, { publicationTypes: ["Journal Article", "Retracted Publication"], corrections: [{ type: "RetractionIn", id: "11111111" }] });
    const out = await fetchFulltext({ id: PMID, doi: DOI }, new LRUBackend(), pubmed([own]).client, deps(europePmc([retractedByDoi]).adapter));
    expect(out).toMatchObject({ source: "none", fulltext: "The record's abstract." });
    expect(out.warning!.startsWith(RETRACTED_START)).toBe(true);
    expect(out.warning).toContain(`pubmed ${DOI_NOTICE}`);
    expect(out.warning).toContain("pubmed 11111111");
    // The id's record is flagged too, so the flags aren't the DOI's alone: nothing is said of whose paper.
    expect(out.warning).not.toContain("that is flagged");
    // A record with no flag on either side adds nothing.
    const quiet = await fetchFulltext({ id: PMID, doi: DOI }, new LRUBackend(), pubmed([plain(PMID)]).client, deps(europePmc([{ ...retractedByDoi, title: "Critical review", publicationTypes: [], corrections: [] }]).adapter));
    expect(quiet.warning).not.toMatch(/RETRACTED|NOTICE|EXPRESSION/);
  });

  it("leaves the DOI's record out of the warning for a DOI the id's record confirms, and for the text of the id's PMCID", async () => {
    // The record has the DOI given: nothing is looked up by it, and a flag Europe PMC's record of the DOI might carry is the id's own.
    const confirmed = plain(PMID, { doi: DOI });
    const { fetchByDoi, adapter } = europePmc([retractedByDoi]);
    const out = await fetchFulltext({ id: PMID, doi: DOI }, new LRUBackend(), pubmed([confirmed]).client, deps(adapter));
    expect(out.source).toBe("none");
    expect(out.warning).not.toMatch(/RETRACTED/);
    expect(fetchByDoi).not.toHaveBeenCalled();

    // Europe PMC's text of a PMCID is the PMCID's article, not the DOI's, even when the DOI's record, flagged, is cached.
    const cache = new LRUBackend();
    const { client } = pubmed([]);
    await fetchFulltext({ id: "weird-id-xyz", doi: DOI }, cache, client, deps(europePmc([retractedByDoi]).adapter));
    const ofPmcid = europePmc([retractedByDoi], [plain(PMC)]);
    const text = await fetchFulltext({ id: PMC, doi: DOI }, cache, client, {
      ...deps(ofPmcid.adapter),
      fetchUrl: async (url: string) => ({ ok: true, status: 200, contentType: "application/xml", finalUrl: url, text: "<xml/>" }),
      jatsToMarkdown: async () => "# Text\n\n" + "content ".repeat(200),
    });
    expect(text.source).toBe("europepmc");
    expect(text.warning).toBeUndefined();
  });

  it("still refuses a DOI that is not the PMID's, as before", async () => {
    await expect(
      fetchFulltext({ id: PMID, doi: DOI }, new LRUBackend(), pubmed([plain(PMID, { doi: "10.1371/journal.pmed.0020124" })]).client, deps(europePmc([retractedByDoi]).adapter)),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("a fallback for a record without a DOI says that the routes that go by a DOI were not tried", () => {
  it("names Unpaywall and the publisher's site for a PMID whose record has a PMCID and no DOI, and asks neither", async () => {
    const record = plain("22428439", { pmcid: "PMC6181682" });
    const { lookup, client } = unpaywall();
    const fetchUrl = answering();
    const out = await fetchFulltext({ id: "22428439" }, new LRUBackend(), pubmed([record]).client, { unpaywall: client, fetchUrl });
    expect(out).toMatchObject({ source: "none", fulltext: "The record's abstract." });
    expect(out).not.toHaveProperty("doi");
    expect(out.warning).toBe(
      "No full text found; returned the abstract only. Europe PMC has no open-access full text for PMC6181682. The record has no DOI, so Unpaywall and the publisher's site were not tried.",
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(requested(fetchUrl)).toEqual(["https://www.ebi.ac.uk/europepmc/webservices/rest/PMC6181682/fullTextXML"]);
  });

  it("names the proxy too when one is configured, which goes by the DOI as well, and fetches none of them", async () => {
    const { client } = unpaywall();
    const fetchUrl = answering();
    const out = await fetchFulltext({ id: "22428439" }, new LRUBackend(), pubmed([plain("22428439", { pmcid: "PMC6181682" })]).client, {
      unpaywall: client,
      fetchUrl,
      proxyPrefix: "https://proxy.example",
    });
    expect(out.warning).toContain("The record has no DOI, so Unpaywall, the proxy and the publisher's site were not tried.");
    expect(requested(fetchUrl)).toHaveLength(1);
  });

  it("adds the record's url for an id of Europe PMC, as a place a browser may open, and does not fetch it", async () => {
    const url = "https://arxiv.org/abs/2007.09477v2";
    const record = plain("PPR270079", { database: "europepmc", url });
    const fetchUrl = answering();
    const out = await fetchFulltext({ id: "PPR270079" }, new LRUBackend(), pubmed([]).client, {
      unpaywall: unpaywall().client,
      fetchUrl,
      adapter: europePmc([], [record]).adapter,
    });
    expect(out).toMatchObject({ source: "none", fulltext: "The record's abstract." });
    expect(out.warning).toBe(
      `No full text found; returned the abstract only. Europe PMC has no open-access full text for PPR270079. The record has no DOI, so Unpaywall and the publisher's site were not tried. A browser may open ${url}.`,
    );
    expect(requested(fetchUrl)).toEqual(["https://www.ebi.ac.uk/europepmc/webservices/rest/PPR270079/fullTextXML"]);
  });

  it("offers no url for a PMID, even when its record has one", async () => {
    // A Europe PMC record cached for the PMID would carry one, and the warning would then depend on what the cache holds.
    const record = plain("22428439", { pmcid: "PMC6181682", url: "https://europepmc.org/article/MED/22428439" });
    const out = await fetchFulltext({ id: "22428439" }, new LRUBackend(), pubmed([record]).client, { unpaywall: unpaywall().client, fetchUrl: answering() });
    expect(out.warning).toContain("The record has no DOI, so Unpaywall and the publisher's site were not tried.");
    expect(out.warning).not.toContain("A browser may open");
    expect(out.warning).not.toContain("europepmc.org/article");
  });

  it("leaves the url out when the record has none, and says nothing of it for a DOI that was tried", async () => {
    const none = await fetchFulltext({ id: "PPR270079" }, new LRUBackend(), pubmed([]).client, {
      unpaywall: unpaywall().client,
      fetchUrl: answering(),
      adapter: europePmc([], [plain("PPR270079", { database: "europepmc" })]).adapter,
    });
    expect(none.warning).toContain("so Unpaywall and the publisher's site were not tried.");
    expect(none.warning).not.toContain("A browser may open");

    // With a DOI the routes ran, and each says what it answered; nothing was skipped.
    const { lookup, client } = unpaywall();
    const tried = await fetchFulltext({ id: PMID }, new LRUBackend(), pubmed([plain(PMID, { doi: DOI, pmcid: PMC })]).client, { unpaywall: client, fetchUrl: answering() });
    expect(lookup).toHaveBeenCalled();
    expect(tried.warning).toContain("Unpaywall found no open-access copy");
    expect(tried.warning).not.toContain("no DOI");
  });

  it("says it for a ChinaXiv record, which has none, without offering its own page", async () => {
    const record: Article = { ...plain("chinaxiv-202401.00027"), database: "chinaxiv", machineTranslated: true, url: "https://chinarxiv.org/items/chinaxiv-202401.00027" };
    const out = await fetchFulltext({ id: record.id }, new LRUBackend(), pubmed([]).client, {
      adapter: (database) => (database === "chinaxiv" ? { fetch: async () => [], fetchFull: async () => [record], fetchText: async () => null } : undefined),
    });
    expect(out).toMatchObject({ source: "none", fulltext: "The record's abstract." });
    expect(out.warning).toContain("ChinaRxiv has no text for this record. The record has no DOI, so Unpaywall and the publisher's site were not tried. Machine translation");
    expect(out.warning).not.toContain("A browser may open");
  });
});

describe("the DOI's record that couldn't be read is said not to have been, and the DOI's paper is named when only it is flagged", () => {
  const deps = (adapter: FulltextDeps["adapter"]): FulltextDeps => ({ unpaywall: unpaywall().client, fetchUrl: answering(403), proxyPrefix: "", adapter });
  const down: FulltextDeps["adapter"] = () => ({ fetch: async () => [], fetchByDoi: async () => Promise.reject(new Error("Europe PMC is down")) });
  /** A PDF copy of the DOI, so that the call returns a text of it. */
  const copy = (adapter: FulltextDeps["adapter"]): FulltextDeps => ({
    unpaywall: { lookup: async () => ({ status: "found", result: { doi: DOI, isOa: true, urls: ["https://oa.example/copy.pdf"] } }), sharedContact: false } as unknown as UnpaywallClient,
    fetchUrl: async (url: string) => ({ ok: true, status: 200, contentType: "application/pdf", finalUrl: url, bytes: new Uint8Array([1]) }),
    pdfToText: async () => "Text. " + "content ".repeat(200),
    adapter,
  });

  it(`says that the status wasn't checked when the DOI's record outlasts ${STANDING_WAIT_MS} ms, and has it for the next call`, async () => {
    // The issue's call on a cold cache: the lookup is later than its wait, which is as it was, so the warning says so.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const cache = new LRUBackend();
    const { client } = pubmed([]);
    let release!: (found: Article) => void;
    const late = new Promise<Article>((resolve) => (release = resolve));
    const slow: FulltextDeps["adapter"] = () => ({ fetch: async () => [], fetchByDoi: () => late });
    const call = fetchFulltext({ id: NO_ID, doi: DOI }, cache, client, deps(slow));
    await vi.advanceTimersByTimeAsync(STANDING_WAIT_MS);
    const out = await call;
    expect(out).toMatchObject({ source: "none", doi: DOI });
    expect(out.warning!.startsWith(`${unchecked(DOI)} No full text found, and no abstract is available.`)).toBe(true);
    expect(out.warning).not.toContain("RETRACTED");

    // The record arrives after the call returned and is kept: the next call is flagged, and has nothing left unchecked.
    release(retractedByDoi);
    await vi.advanceTimersByTimeAsync(0);
    const next = await fetchFulltext({ id: NO_ID, doi: DOI }, cache, client, deps(europePmc().adapter));
    expect(next.warning!.startsWith(RETRACTED_START)).toBe(true);
    expect(next.warning).not.toContain("wasn't checked");
  });

  it("says it for a lookup that failed, for a text of the DOI as well as the fallback, but not for an answer of none", async () => {
    const { client } = pubmed([]);
    for (const id of [NO_ID, PMID, "weird-id-xyz"]) {
      const out = await fetchFulltext({ id, doi: DOI }, new LRUBackend(), client, deps(down));
      expect(out.source, id).toBe("none");
      expect(out.warning!.startsWith(unchecked(DOI)), id).toBe(true);
    }
    const text = await fetchFulltext({ id: NO_ID, doi: DOI }, new LRUBackend(), client, copy(down));
    expect(text).toMatchObject({ source: "unpaywall", doi: DOI });
    expect(text.warning).toBe(unchecked(DOI));

    // Europe PMC answered that it has no record of the DOI: that is an answer, and there is nothing to say.
    const answered = await fetchFulltext({ id: NO_ID, doi: DOI }, new LRUBackend(), client, deps(europePmc().adapter));
    expect(answered.warning!.startsWith("No full text found")).toBe(true);
    // Nor for the later parts of a text, which ask for no record, nor for a DOI the id's record confirms.
    expect((await fetchFulltext({ id: NO_ID, doi: DOI, offset: 100 }, new LRUBackend(), client, deps(down))).warning).not.toContain("wasn't checked");
    const confirmed = await fetchFulltext({ id: PMID, doi: DOI }, new LRUBackend(), pubmed([plain(PMID, { doi: DOI })]).client, deps(down));
    expect(confirmed.warning).not.toContain("wasn't checked");
  });

  it("puts it after the flag of the id's own record, which was read", async () => {
    const own: Article = plain(PMID, { publicationTypes: ["Journal Article", "Retracted Publication"], corrections: [{ type: "RetractionIn", id: "11111111" }] });
    const out = await fetchFulltext({ id: PMID, doi: DOI }, new LRUBackend(), pubmed([own]).client, deps(down));
    expect(out.warning!.startsWith(`${RETRACTED_START} Linked notice: pubmed 11111111 (literature_fetch). ${unchecked(DOI)} `)).toBe(true);
  });

  it("names the DOI's paper when only its record is flagged and the id's record, which is read, is not", async () => {
    // 22428439 given with the DOI of a retracted paper: the record has no DOI, so the DOI isn't refused, and the abstract is the PMID's.
    const record = plain("22428439", { pmcid: "PMC6181682", abstract: "The PMID's abstract." });
    const out = await fetchFulltext({ id: "22428439", doi: DOI }, new LRUBackend(), pubmed([record]).client, deps(europePmc([retractedByDoi]).adapter));
    expect(out).toMatchObject({ source: "none", fulltext: "The PMID's abstract." });
    expect(
      out.warning!.startsWith(
        `${RETRACTED_START} Linked notice: pubmed ${DOI_NOTICE} (literature_fetch). It is the paper of doi ${DOI} that is flagged; no record of 22428439 confirms that DOI.`,
      ),
    ).toBe(true);

    // A text of the DOI is that paper's, and needs no saying; an id with no article of its own has none to tell it from.
    const noPmcid = { ...record, pmcid: undefined };
    const text = await fetchFulltext({ id: "22428439", doi: DOI }, new LRUBackend(), pubmed([noPmcid]).client, copy(europePmc([retractedByDoi]).adapter));
    expect(text).toMatchObject({ source: "unpaywall", doi: DOI });
    expect(text.warning).toBe(`${RETRACTED_START} Linked notice: pubmed ${DOI_NOTICE} (literature_fetch).`);
    const junk = await fetchFulltext({ id: "weird-id-xyz", doi: DOI }, new LRUBackend(), pubmed([]).client, deps(europePmc([retractedByDoi]).adapter));
    expect(junk.warning).not.toContain("that is flagged");
  });

  it("names the flags that only the DOI's record has when the id's record has others", async () => {
    const run = async (own: Article, byDoi: Article) =>
      (await fetchFulltext({ id: PMID, doi: DOI }, new LRUBackend(), pubmed([own]).client, deps(europePmc([byDoi]).adapter))).warning!;
    const concern: Article = plain(PMID, { corrections: [{ type: "ExpressionOfConcernIn", id: "22222222" }] });

    // An expression of concern on the id and a retraction on the DOI: the retraction is the DOI's paper's, and is said to be.
    const mixed = await run(concern, retractedByDoi);
    expect(mixed.startsWith(RETRACTED_START)).toBe(true);
    expect(mixed).toContain("EXPRESSION OF CONCERN: one is linked to this record");
    expect(mixed).toContain(`The RETRACTED flag belongs to the paper of doi ${DOI}; no record of ${PMID} confirms that DOI.`);
    expect(mixed).not.toContain("It is the paper of doi");

    // The DOI's record has the id's flag too and another: only the other is named.
    const both = await run(concern, { ...retractedByDoi, corrections: [...retractedByDoi.corrections!, { type: "ExpressionOfConcernIn", id: "33333333" }] });
    expect(both).toContain("pubmed 22222222, pubmed 33333333");
    expect(both).toContain(`The RETRACTED flag belongs to the paper of doi ${DOI}; no record of ${PMID} confirms that DOI.`);

    // The id's record retracted, the DOI's retracted with an expression of concern: the concern is the DOI's.
    const retracted: Article = plain(PMID, { publicationTypes: ["Journal Article", "Retracted Publication"], corrections: [{ type: "RetractionIn", id: "11111111" }] });
    const other = await run(retracted, { ...retractedByDoi, corrections: [...retractedByDoi.corrections!, { type: "ExpressionOfConcernIn", id: "33333333" }] });
    expect(other).toContain(`The EXPRESSION OF CONCERN flag belongs to the paper of doi ${DOI}; no record of ${PMID} confirms that DOI.`);
    expect(other).not.toContain("RETRACTED flag belongs");

    // Two flags that only the DOI's record has, beside a notice on the id: both named. The same flags on both sides: none.
    const notice: Article = plain(PMID, { publicationTypes: ["Retraction of Publication"] });
    const plural = await run(notice, { ...retractedByDoi, corrections: [...retractedByDoi.corrections!, { type: "ExpressionOfConcernIn", id: "33333333" }] });
    expect(plural).toContain(`The RETRACTED and EXPRESSION OF CONCERN flags belong to the paper of doi ${DOI}; no record of ${PMID} confirms that DOI.`);
    const same = await run(retracted, retractedByDoi);
    expect(same).not.toMatch(/belongs?|that is flagged/);
  });
});

describe("a record that couldn't be read is not said to have no DOI", () => {
  /** An adapter whose lookups of a record fail: `fetch` returns none for a failed request (as RestAdapter's does), `find` throws. */
  const unreadable = (): FulltextDeps["adapter"] => () => ({
    fetch: async () => [],
    find: async () => {
      throw new Error("Europe PMC is down");
    },
  });
  /** An adapter whose `fetch` throws outright. */
  const throwing = (): FulltextDeps["adapter"] => () => ({
    fetch: async () => {
      throw new Error("Europe PMC is down");
    },
    find: async () => {
      throw new Error("Europe PMC is down");
    },
  });

  it("says that no DOI was known for a PMCID and a preprint whose record failed, and no more", async () => {
    for (const [id, adapter] of [
      ["PMC6181682", unreadable()],
      ["PPR270079", unreadable()],
      ["PPR270079", throwing()],
    ] as const) {
      const fetchUrl = answering();
      const { lookup, client } = unpaywall();
      const out = await fetchFulltext({ id }, new LRUBackend(), pubmed([]).client, { unpaywall: client, fetchUrl, adapter });
      expect(out.source, id).toBe("none");
      expect(out.warning, id).toBe(
        `No full text found, and no abstract is available. Europe PMC has no open-access full text for ${id}. The record couldn't be read, so no DOI was known and Unpaywall and the publisher's site were not tried.`,
      );
      expect(out.warning).not.toContain("has no DOI");
      expect(lookup).not.toHaveBeenCalled();
      expect(requested(fetchUrl)).toHaveLength(1);
    }
  });

  it("names the proxy as well when one is configured, and still says that a record which was read has no DOI", async () => {
    const out = await fetchFulltext({ id: "PMC6181682" }, new LRUBackend(), pubmed([]).client, {
      unpaywall: unpaywall().client,
      fetchUrl: answering(),
      adapter: unreadable(),
      proxyPrefix: "https://proxy.example",
    });
    expect(out.warning).toContain("The record couldn't be read, so no DOI was known and Unpaywall, the proxy and the publisher's site were not tried.");
    // Read, with no DOI: the record has none.
    const read = await fetchFulltext({ id: "PPR270079" }, new LRUBackend(), pubmed([]).client, {
      unpaywall: unpaywall().client,
      fetchUrl: answering(),
      adapter: europePmc([], [plain("PPR270079", { database: "europepmc" })]).adapter,
    });
    expect(read.warning).toContain("The record has no DOI, so Unpaywall and the publisher's site were not tried.");
    expect(read.warning).not.toContain("couldn't be read, so");
  });
});
