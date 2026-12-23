import { describe, it, expect, vi, afterEach } from "vitest";
import { NcbiClient, searchPubMed, fetchPubMed } from "../src/core/pubmed";
import { PubMedAdapter } from "../src/core/adapters/pubmed";
import { PROJECT_CONTACT_EMAIL } from "../src/core/version";
import { LRUBackend } from "../src/core/cache";
import { classifyArticle } from "../src/core/grader";
import { CORRECTION_TYPES, type NcbiArticle, type SearchInput } from "../src/core/types";

const EFETCH_XML = `<?xml version="1.0" ?>
<PubmedArticleSet>
  <PubmedArticle>
    <MedlineCitation>
      <PMID Version="1">11111111</PMID>
      <Article>
        <ArticleTitle>Creatine supplementation and cognition</ArticleTitle>
        <Abstract>
          <AbstractText Label="BACKGROUND">Creatine may affect cognition.</AbstractText>
          <AbstractText Label="METHODS">A double-blind randomized controlled trial.</AbstractText>
          <AbstractText Label="RESULTS">Memory improved.</AbstractText>
        </Abstract>
        <PublicationTypeList>
          <PublicationType UI="D016449">Randomized Controlled Trial</PublicationType>
          <PublicationType UI="D016428">Journal Article</PublicationType>
        </PublicationTypeList>
      </Article>
      <CommentsCorrectionsList>
        <CommentsCorrections RefType="CommentIn">
          <RefSource>J Test. 2022;1:2.</RefSource>
          <PMID Version="1">33333333</PMID>
        </CommentsCorrections>
        <CommentsCorrections RefType="RetractionIn">
          <RefSource>J Test. 2023;2:3.</RefSource>
          <PMID Version="1">44444444</PMID>
        </CommentsCorrections>
        <CommentsCorrections RefType="ErratumIn">
          <RefSource>J Test. 2023;2:4.</RefSource>
        </CommentsCorrections>
      </CommentsCorrectionsList>
      <MeshHeadingList>
        <MeshHeading>
          <DescriptorName UI="D003401" MajorTopicYN="Y">Creatine</DescriptorName>
          <QualifierName UI="Q000008" MajorTopicYN="N">administration &amp; dosage</QualifierName>
        </MeshHeading>
        <MeshHeading>
          <DescriptorName UI="D006801" MajorTopicYN="N">Humans</DescriptorName>
        </MeshHeading>
      </MeshHeadingList>
    </MedlineCitation>
  </PubmedArticle>
  <PubmedArticle>
    <MedlineCitation>
      <PMID Version="1">22222222</PMID>
      <Article>
        <ArticleTitle>A narrative review of nootropics</ArticleTitle>
        <Abstract>
          <AbstractText>This narrative review summarizes nootropic evidence.</AbstractText>
        </Abstract>
        <PublicationTypeList>
          <PublicationType UI="D016454">Review</PublicationType>
        </PublicationTypeList>
      </Article>
    </MedlineCitation>
  </PubmedArticle>
</PubmedArticleSet>`;

describe("NcbiClient.parseEfetch", () => {
  const client = new NcbiClient({ email: "test@example.com" });
  const parsed = client.parseEfetch(EFETCH_XML);

  it("parses both articles", () => {
    expect(parsed.size).toBe(2);
    expect(parsed.has("11111111")).toBe(true);
    expect(parsed.has("22222222")).toBe(true);
  });

  it("concatenates structured multi-section abstracts with labels", () => {
    const a = parsed.get("11111111");
    expect(a?.abstract).toContain("BACKGROUND: Creatine may affect cognition.");
    expect(a?.abstract).toContain("METHODS: A double-blind randomized controlled trial.");
    expect(a?.abstract).toContain("RESULTS: Memory improved.");
  });

  it("extracts publication types (array and single forms)", () => {
    expect(parsed.get("11111111")?.publicationTypes).toEqual([
      "Randomized Controlled Trial",
      "Journal Article",
    ]);
    expect(parsed.get("22222222")?.publicationTypes).toEqual(["Review"]);
  });

  it("extracts MeSH descriptor names and an empty list when there are none", () => {
    expect(parsed.get("11111111")?.meshHeadings).toEqual(["Creatine", "Humans"]);
    expect(parsed.get("22222222")?.meshHeadings).toEqual([]);
  });

  it("keeps retraction/erratum links (with their PMID when given) and drops comment links", () => {
    expect(parsed.get("11111111")?.corrections).toEqual([{ type: "RetractionIn", id: "44444444" }, { type: "ErratumIn" }]);
    expect(parsed.get("22222222")?.corrections).toEqual([]);
  });

  it("handles an unlabeled single abstract section", () => {
    expect(parsed.get("22222222")?.abstract).toBe(
      "This narrative review summarizes nootropic evidence.",
    );
  });
});

// AbstractText is mixed content. Fragments of PMIDs 40292479, 32599716, 38418482 and 30243806
// as efetch returns them (2026-10-22), which 0.6.0 returned as "(= 0.03)", "31 &#xb1; 8 years",
// "consecutiveP-MRS scans" and "haemoglobin Aover time".
const MIXED_XML = `<?xml version="1.0" ?>
<PubmedArticleSet>
  <PubmedArticle><MedlineCitation><PMID Version="1">40292479</PMID><Article><Abstract><AbstractText><b>Background/Objectives</b>: Creatine monohydrate (CrM) is considered to be one of the most effective supplements. <b>Methods</b>: Sixty-three (34 females, 29 males, 31 &#xb1; 8 years) participants were randomised. Lean mass increased more with CrM (<i>p</i> = 0.03).</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle>
  <PubmedArticle><MedlineCitation><PMID Version="1">32599716</PMID><Article><Abstract><AbstractText>Twenty-two participants were randomized to supplement with creatine (CR: <i>n</i> = 13, 26 &#xb1; 4 yrs; 0.0055 g&#xb7;kg<sup>-1</sup> post training set).</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle>
  <PubmedArticle><MedlineCitation><PMID Version="1">38418482</PMID><Article><Abstract><AbstractText>Two consecutive <sup>31</sup>P-MRS scans, <sup>1</sup>H-MRS, and cognitive tests were performed during 21&#xa0;h of sleep deprivation.</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle>
  <PubmedArticle><MedlineCitation><PMID Version="1">30243806</PMID><Article><Abstract>
    <AbstractText Label="METHODS">The primary outcome was the change in haemoglobin A<sub>1c</sub> over time.</AbstractText>
    <AbstractText Label="RESULTS">[MD (95% CI)&#x2009;=&#x2009;-0.38% (-0.62, -0.15)]; p &lt; 0.05 &amp; more.</AbstractText>
    <AbstractText Label="EMPTY"></AbstractText>
  </Abstract></Article></MedlineCitation></PubmedArticle>
</PubmedArticleSet>`;

describe("NcbiClient.parseEfetch — mixed-content abstracts", () => {
  const parsed = new NcbiClient({ email: "test@example.com" }).parseEfetch(MIXED_XML);
  const abstract = (pmid: string): string | undefined => parsed.get(pmid)?.abstract;

  it("keeps the text of inline elements", () => {
    expect(abstract("40292479")).toContain("Background/Objectives: Creatine monohydrate");
    expect(abstract("40292479")).toContain("effective supplements. Methods: Sixty-three");
    expect(abstract("40292479")).toContain("(p = 0.03)");
    expect(abstract("32599716")).toContain("(CR: n = 13,");
    expect(abstract("30243806")).toContain("haemoglobin A1c over time");
  });

  it("decodes character references, and writes a superscript of digits and signs as superscript characters", () => {
    expect(abstract("40292479")).toContain("31 ± 8 years");
    expect(abstract("32599716")).toContain("0.0055 g·kg⁻¹ post");
    expect(abstract("38418482")).toBe(
      "Two consecutive ³¹P-MRS scans, ¹H-MRS, and cognitive tests were performed during 21 h of sleep deprivation.",
    );
  });

  it("keeps labels, decodes escaped text once, and drops a section without text", () => {
    expect(abstract("30243806")).toBe(
      "METHODS: The primary outcome was the change in haemoglobin A1c over time.\n" +
        "RESULTS: [MD (95% CI) = -0.38% (-0.62, -0.15)]; p < 0.05 & more.",
    );
  });
});

// NCBI's esummary returns an ERROR-DOC object (uid + error, no title) for uids it
// doesn't recognize instead of omitting the key — e.g. for a nonexistent PMID. These
// tests exercise the real esummary()/fetchPubMed() parse path (real HTTP layer mocked
// via vi.stubGlobal("fetch", ...), not a fake NcbiClient) to prove such docs are
// skipped rather than turned into empty stub articles.
describe("NcbiClient.esummary error-doc handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const VALID_DOC = {
    uid: "11111111",
    title: "Creatine and cognition.",
    fulljournalname: "J Test",
    pubdate: "2021",
    authors: [{ name: "Doe J" }],
    pubtype: ["Journal Article"],
  };
  const ESUMMARY_PAYLOAD = {
    result: {
      uids: ["11111111", "99999999"],
      "11111111": VALID_DOC,
      "99999999": { uid: "99999999", error: "cannot get document summary" },
    },
  };

  it("skips the ERROR-DOC for a nonexistent PMID but keeps a valid doc in the same batch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(ESUMMARY_PAYLOAD), { status: 200 })),
    );

    const client = new NcbiClient({ email: "test@example.com" });
    const out = await client.esummary(["11111111", "99999999"]);

    expect(out.has("99999999")).toBe(false);
    expect(out.get("11111111")?.title).toBe("Creatine and cognition");
  });

  it("keeps the electronic publication date next to the issue date", async () => {
    // PMID 30243806: issue 2019 Apr, online 2018 Sep 20 (esummary, 2026-10-22).
    const payload = {
      result: {
        uids: ["30243806", "11111111"],
        "30243806": { ...VALID_DOC, uid: "30243806", pubdate: "2019 Apr", epubdate: "2018 Sep 20" },
        "11111111": { ...VALID_DOC, epubdate: "" },
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 })));

    const out = await new NcbiClient({ email: "test@example.com" }).esummary(["30243806", "11111111"]);
    expect(out.get("30243806")).toMatchObject({ pubDate: "2019 Apr", epubDate: "2018 Sep 20" });
    expect(out.get("11111111")).not.toHaveProperty("epubDate");
  });

  it("fetchPubMed reports the nonexistent PMID as missing instead of a stub article", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("efetch.fcgi")
          ? new Response("<PubmedArticleSet></PubmedArticleSet>", { status: 200 })
          : new Response(JSON.stringify(ESUMMARY_PAYLOAD), { status: 200 }),
      ),
    );

    const client = new NcbiClient({ email: "test@example.com" });
    const out = await fetchPubMed({ ids: ["11111111", "99999999"] }, new LRUBackend(), client);

    expect(out.missing).toEqual(["99999999"]);
    expect(out.articles.map((a) => a.id)).toEqual(["11111111"]);
    expect(out.articles.find((a) => a.id === "99999999")).toBeUndefined();
  });
});

// A fake client lets us exercise the orchestrator without hitting the network.
function fakeClient(): NcbiClient {
  const summaries = new Map<string, NcbiArticle>([
    [
      "11111111",
      {
        id: "11111111",
        title: "Creatine and cognition",
        authors: ["Doe J"],
        journal: "J Test",
        pubDate: "2021",
        publicationTypes: ["Randomized Controlled Trial", "Journal Article"],
      },
    ],
    [
      "22222222",
      {
        id: "22222222",
        title: "Narrative review of nootropics",
        authors: ["Roe R"],
        journal: "J Rev",
        pubDate: "2020",
        publicationTypes: ["Review"],
      },
    ],
  ]);
  return {
    esearch: async () => ({ count: 2, pmids: ["11111111", "22222222"], more: false }),
    esummary: async (pmids: string[]) => new Map(pmids.map((p) => [p, summaries.get(p)!])),
    efetch: async () =>
      new Map([
        ["11111111", { abstract: "A double-blind randomized controlled trial in 40 adults.", publicationTypes: ["Randomized Controlled Trial"], meshHeadings: ["Humans"], corrections: [], registrations: [] }],
        ["22222222", { abstract: "This narrative review summarizes evidence.", publicationTypes: ["Review"], meshHeadings: [], corrections: [{ type: "RetractionIn", id: "55555555" }], registrations: [] }],
      ]),
  } as unknown as NcbiClient;
}

describe("searchPubMed orchestration", () => {
  it("classifies results and preserves esearch order", async () => {
    const out = await searchPubMed({ query: "creatine" }, new LRUBackend(), fakeClient());
    expect(out.total).toBe(2);
    expect(out.articles.map((a) => a.id)).toEqual(["11111111", "22222222"]);
    expect(out.articles[0]?.studyType).toBe("randomized-controlled-trial");
    expect(out.articles[0]?.designTier).toBe(4);
    expect(out.articles[0]?.meshHeadings).toEqual(["Humans"]);
    // 22222222's efetch record carries a retraction link (see the retraction test below).
    expect(out.articles[1]?.studyType).toBe("review");
    expect(out.page).toBe(1);
    expect(out).not.toHaveProperty("nextPage");
  });

  it("returns the page, and nextPage while esearch says records follow it", async () => {
    const client = fakeClient();
    const pmids = ["11111111", "22222222"];
    const esearch = vi.spyOn(client, "esearch").mockResolvedValue({ count: 25, pmids, more: true });
    const run = (input: Partial<SearchInput>) => searchPubMed({ query: "x", ...input }, new LRUBackend(), client);

    expect(await run({})).toMatchObject({ page: 1, nextPage: 2, total: 25 });
    expect(await run({ page: 2 })).toMatchObject({ page: 2, nextPage: 3 });
    expect(esearch).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
    esearch.mockResolvedValue({ count: 25, pmids, more: false });
    expect(await run({ page: 3 })).toMatchObject({ page: 3, total: 25 });
    expect(await run({ page: 3 })).not.toHaveProperty("nextPage");
  });

  it("rejects a page that is not a whole number from 1", async () => {
    const esearch = vi.fn();
    const client = { esearch } as unknown as NcbiClient;
    for (const page of [0, -1, 1.5, Number.NaN]) {
      await expect(searchPubMed({ query: "x", page }, new LRUBackend(), client)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(esearch).not.toHaveBeenCalled();
  });

  it("passes on esearch's warning, with the records of a page that reaches the 9,999th or none, and without No results returned", async () => {
    const client = fakeClient();
    const warning = "PubMed serves only the first 9,999 records of a search.";
    const esearch = vi.spyOn(client, "esearch").mockResolvedValue({ count: 50_000, pmids: ["11111111", "22222222"], more: false, warning });
    const run = (page: number) => searchPubMed({ query: "x", page, maxResults: 50 }, new LRUBackend(), client);
    const last = await run(200);
    expect(last.articles).toHaveLength(2);
    expect(last).not.toHaveProperty("nextPage");
    expect(last.warnings?.[0]).toBe(warning);
    expect(last.warnings).not.toContain("No results returned.");

    esearch.mockResolvedValue({ count: 50_000, pmids: [], more: false, warning });
    const past = await run(201);
    expect(past).toMatchObject({ articles: [], total: 50_000, page: 201 });
    expect(past).not.toHaveProperty("nextPage");
    expect(past.warnings).toEqual([warning]);

    esearch.mockResolvedValue({ count: 3, pmids: [], more: false });
    expect((await run(1)).warnings).toEqual(["No results returned."]);
  });

  it("filters by minDesignTier, and says it leaves out unrated records", async () => {
    const out = await searchPubMed({ query: "x", minDesignTier: 4 }, new LRUBackend(), fakeClient());
    expect(out.articles).toHaveLength(1);
    expect(out.articles[0]?.id).toBe("11111111");
    expect(out.warnings).toEqual([
      expect.stringContaining("leaves out every record with an unknown design tier"),
      expect.stringContaining("filter kept 1 of the 2 records this page fetched"),
    ]);
  });

  it("says what the filter leaves out when PubMed returns nothing", async () => {
    const client = fakeClient();
    vi.spyOn(client, "esearch").mockResolvedValueOnce({ count: 0, pmids: [], more: false });
    const out = await searchPubMed({ query: "creatine meta-analysis", minDesignTier: 3 }, new LRUBackend(), client);
    expect(out.warnings).toEqual([
      expect.stringContaining("leaves out every record with an unknown design tier"),
      expect.stringContaining("No articles matched this query"),
    ]);
  });

  it("explains an animal-study filter that finds none, unless minDesignTier is what left them out", async () => {
    const none = await searchPubMed({ query: "x", studyTypes: ["animal-study"] }, new LRUBackend(), fakeClient());
    expect(none.warnings).toEqual([expect.stringContaining("filter kept 0 of the 2 records"), expect.stringContaining("flagged animals-not-humans")]);

    const esearch = vi.fn();
    const client = fakeClient();
    vi.spyOn(client, "esearch").mockImplementation(esearch);
    const below = await searchPubMed({ query: "x", studyTypes: ["animal-study"], minDesignTier: 1 }, new LRUBackend(), client);
    expect(below).toMatchObject({ articles: [], total: 0 });
    expect(below.warnings).toEqual(["animal-study (designTier 0) records are below minDesignTier 1, so none are kept. Lower minDesignTier to keep them."]);
    expect(esearch).not.toHaveBeenCalled();
  });

  it("filters by study type", async () => {
    const out = await searchPubMed({ query: "x", studyTypes: ["review"] }, new LRUBackend(), fakeClient());
    expect(out.articles).toHaveLength(1);
    expect(out.articles[0]?.studyType).toBe("review");
  });

  it("flags a retraction that only efetch's correction links carry", async () => {
    const out = await searchPubMed({ query: "x" }, new LRUBackend(), fakeClient());
    expect(out.articles[1]).toMatchObject({ studyType: "review", designTier: 0, flags: ["retracted"] });
  });

  it("does not cache a summary whose efetch failed, so its retraction links are fetched next time", async () => {
    // Abstracts never expire, so they can outlive an expired summary.
    const cache = new LRUBackend();
    cache.setAbstract("11111111", "Cached abstract.");
    cache.setAbstract("22222222", "Cached abstract.");
    const client = fakeClient();
    vi.spyOn(client, "efetch").mockRejectedValueOnce(new Error("HTTP 429"));

    const first = await searchPubMed({ query: "x" }, cache, client);
    expect(first.warnings?.some((w) => /abstracts and MeSH headings/.test(w))).toBe(true);
    expect(cache.getSummary("22222222")).toBeNull();

    const second = await searchPubMed({ query: "x" }, cache, client);
    expect(second.articles[1]).toMatchObject({ designTier: 0, flags: ["retracted"] });
  });
});

describe("fetchPubMed metadata refresh", () => {
  it("re-runs efetch for a refreshed summary even when its abstract is cached", async () => {
    const cache = new LRUBackend();
    cache.setAbstract("22222222", "Cached abstract.");
    const client = fakeClient();
    const efetch = vi.spyOn(client, "efetch");
    const out = await fetchPubMed({ ids: ["22222222"] }, cache, client);
    expect(efetch).toHaveBeenCalledWith(["22222222"]);
    // The retraction link arrives with efetch; the cached abstract is not lost.
    expect(out.articles[0]?.corrections).toEqual([{ type: "RetractionIn", id: "55555555" }]);
    expect(out.articles[0]?.abstract).toBeDefined();
  });

  it("does not cache a summary whose efetch failed, so its retraction links are fetched next time", async () => {
    const cache = new LRUBackend();
    cache.setAbstract("22222222", "Cached abstract.");
    const client = fakeClient();
    vi.spyOn(client, "efetch").mockRejectedValueOnce(new Error("HTTP 429"));

    const first = await fetchPubMed({ ids: ["22222222"] }, cache, client);
    expect(first.articles[0]?.corrections).toBeUndefined();
    expect(cache.getSummary("22222222")).toBeNull();

    const second = await fetchPubMed({ ids: ["22222222"] }, cache, client);
    expect(second.articles[0]?.corrections).toEqual([{ type: "RetractionIn", id: "55555555" }]);
  });

  it("replaces a cached summary's older correction links with efetch's", async () => {
    // No cached abstract, so efetch runs for the cached summary.
    const cache = new LRUBackend();
    const client = fakeClient();
    const [stale] = (await client.esummary(["22222222"])).values();
    cache.setSummary("22222222", { ...stale!, corrections: [{ type: "ErratumIn" }] });
    const out = await fetchPubMed({ ids: ["22222222"] }, cache, client);
    expect(out.articles[0]?.corrections).toEqual([{ type: "RetractionIn", id: "55555555" }]);
    expect(cache.getSummary("22222222")?.corrections).toEqual([{ type: "RetractionIn", id: "55555555" }]);
  });

  it("skips efetch when both summary and abstract are cached", async () => {
    const cache = new LRUBackend();
    const client = fakeClient();
    await fetchPubMed({ ids: ["11111111"] }, cache, client);
    const efetch = vi.spyOn(client, "efetch");
    const out = await fetchPubMed({ ids: ["11111111"] }, cache, client);
    expect(efetch).not.toHaveBeenCalled();
    expect(out.articles[0]?.abstract).toBe("A double-blind randomized controlled trial in 40 adults.");
  });
});

describe("NcbiClient requests", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const esearchResponse = (ids: string[]): Response =>
    new Response(JSON.stringify({ esearchresult: { count: String(ids.length), idlist: ids } }), { status: 200 });
  const tooMany = (retryAfter: string): Response => new Response("", { status: 429, headers: { "retry-after": retryAfter } });

  it("narrows the query to the publication types a design filter can keep", async () => {
    const fetchMock = vi.fn(async () => esearchResponse(["1"]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new NcbiClient({ email: "test@example.com" });
    await client.esearch({ query: "creatine[tiab]", studyTypes: ["randomized-controlled-trial"] });
    const term = new URL(String((fetchMock.mock.calls[0] as unknown[])[0])).searchParams.get("term");
    expect(term).toBe('(creatine[tiab]) AND ("Randomized Controlled Trial"[pt] OR "Equivalence Trial"[pt])');

    // A filter that can keep nothing sends no request.
    expect(await client.esearch({ query: "x", studyTypes: ["cohort"] })).toEqual({ count: 0, pmids: [], more: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends both date bounds for a dateRange with one end open, as esearch ignores one sent alone", async () => {
    const fetchMock = vi.fn(async () => esearchResponse(["1"]));
    vi.stubGlobal("fetch", fetchMock);
    const client = new NcbiClient({ email: "test@example.com" });
    const dates = async (dateRange: { from?: string; to?: string }) => {
      await client.esearch({ query: "creatine", dateRange });
      const params = new URL(String((fetchMock.mock.calls.at(-1) as unknown[])[0])).searchParams;
      return [params.get("datetype"), params.get("mindate"), params.get("maxdate")];
    };
    expect(await dates({ from: "2025-03" })).toEqual(["pdat", "2025/03", "3000"]);
    expect(await dates({ to: "2005" })).toEqual(["pdat", "1000", "2005"]);
    expect(await dates({ from: "2019-06-01", to: "2020-05-31" })).toEqual(["pdat", "2019/06/01", "2020/05/31"]);
    expect(await dates({})).toEqual([null, null, null]);
  });

  it("returns the same PMIDs for an identical search, as PubMed's relevance order varies between requests", async () => {
    const orders = [["1", "2"], ["2", "3"], ["4"], ["5"], ["6"]];
    const fetchMock = vi.fn(async () => esearchResponse(orders.shift()!));
    vi.stubGlobal("fetch", fetchMock);
    const client = new NcbiClient({ email: "test@example.com" });
    const first = await client.esearch({ query: "x" });
    expect(await client.esearch({ query: "x" })).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await client.esearch({ query: "y" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const uncached = new NcbiClient({ email: "test@example.com", searchTtlMs: 0 });
    await uncached.esearch({ query: "x" });
    await uncached.esearch({ query: "x" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('with sort "date", returns the records first published last, from PubMed\'s issue-date and date-added orders', async () => {
    // PubMed's pub_date order leads with later issues published online earlier (the semaglutide search, 2026-10-22).
    const dates: Record<string, { pubdate: string; epubdate: string }> = {
      "42886550": { pubdate: "2026 Dec 31", epubdate: "2026 Oct 16" },
      "42894545": { pubdate: "2026 Dec", epubdate: "2026 Oct 17" },
      "42545731": { pubdate: "2027 Jan", epubdate: "2026 Aug 3" },
      "42902597": { pubdate: "2026 Oct 20", epubdate: "2026 Oct 20" },
      "42901618": { pubdate: "2026 Oct 20", epubdate: "2026 Oct 20" },
      "42422741": { pubdate: "2026", epubdate: "2026 Jun 24" },
    };
    const issueOrder = ["42545731", "42886550", "42894545", "42422741"];
    const addedOrder = ["42902597", "42901618", "42894545", "42886550"];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("esummary.fcgi")) {
        const ids = url.searchParams.get("id")!.split(",");
        return new Response(JSON.stringify({ result: { uids: ids, ...Object.fromEntries(ids.map((id) => [id, { uid: id, title: id, ...dates[id] }])) } }));
      }
      return esearchResponse(url.searchParams.get("sort") === "pub_date" ? issueOrder : addedOrder);
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new NcbiClient({ email: "test@example.com" });

    const out = await client.esearch({ query: "semaglutide", sort: "date", maxResults: 4 });
    expect(out.pmids).toEqual(["42902597", "42901618", "42894545", "42886550"]);
    const searches = fetchMock.mock.calls.map(([u]) => new URL(String(u))).filter((u) => u.pathname.endsWith("esearch.fcgi"));
    expect(searches.map((u) => [u.searchParams.get("sort"), u.searchParams.get("retmax")])).toEqual([
      ["pub_date", "100"],
      [null, "100"],
    ]);
    // An identical search is served from memory, and so, once, are the summaries of the PMIDs it returned.
    const requests = fetchMock.mock.calls.length;
    expect(await client.esearch({ query: "semaglutide", sort: "date", maxResults: 4 })).toEqual(out);
    expect([...(await client.esummary(out.pmids)).keys()].sort()).toEqual([...out.pmids].sort());
    expect(fetchMock.mock.calls.length).toBe(requests);
    await client.esummary(out.pmids);
    expect(fetchMock.mock.calls.length).toBe(requests + 1);
  });

  it('with sort "date", pools enough for the page by doubling from 100, and asks esummary for at most 200 at a time', async () => {
    const ids = (from: number) => Array.from({ length: 200 }, (_, i) => String(from + i));
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("esummary.fcgi")) {
        const batch = url.searchParams.get("id")!.split(",");
        return new Response(JSON.stringify({ result: { uids: batch, ...Object.fromEntries(batch.map((id) => [id, { uid: id, pubdate: "2026 Oct 1" }])) } }));
      }
      return esearchResponse(url.searchParams.get("sort") === "pub_date" ? ids(1000) : ids(2000));
    });
    vi.stubGlobal("fetch", fetchMock);
    // A pool of 100 is taken to hold only its first 25 records, fewer than 30, so it doubles to 200.
    const out = await new NcbiClient({ email: "test@example.com" }).esearch({ query: "x", sort: "date", maxResults: 30 });
    expect(out.pmids).toHaveLength(30);
    const summaries = fetchMock.mock.calls.map(([u]) => new URL(String(u))).filter((u) => u.pathname.endsWith("esummary.fcgi"));
    expect(summaries.map((u) => u.searchParams.get("id")!.split(",").length)).toEqual([200, 200]);
    const retmax = fetchMock.mock.calls.map(([u]) => new URL(String(u))).find((u) => u.pathname.endsWith("esearch.fcgi"))!.searchParams.get("retmax");
    expect(retmax).toBe("200");
  });

  /** An esearch response reporting `count` hits, `ids` of them listed. */
  const esearchOf = (count: number, ids: string[]): Response =>
    new Response(JSON.stringify({ esearchresult: { count: String(count), idlist: ids } }), { status: 200 });
  const esearchRequests = (mock: { mock: { calls: unknown[][] } }): URL[] =>
    mock.mock.calls.map(([u]) => new URL(String(u))).filter((u) => u.pathname.endsWith("esearch.fcgi"));
  const range = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
  // An API key lifts the request pacing from 3 to 10 a second.
  const quick = (config: { searchTtlMs?: number } = {}) => new NcbiClient({ email: "test@example.com", apiKey: "test-key", ...config });

  /**
   * A PubMed whose relevance search holds `count` hits, "1", "2", … in that order, served by retstart and retmax
   * (no more than are left). With `drift`, each request sees that order one position later than the one before.
   */
  const relevanceFetch = (count: number, drift = false) => {
    let requests = 0;
    return vi.fn(async (input: string | URL | Request) => {
      const params = new URL(String(input)).searchParams;
      const start = Number(params.get("retstart") ?? 0);
      const length = Math.max(0, Math.min(Number(params.get("retmax")), count - start));
      const shift = drift ? requests++ : 0;
      return esearchOf(count, range(start + 1 + shift, start + length + shift));
    });
  };
  const requestedRanges = (mock: { mock: { calls: unknown[][] } }) =>
    esearchRequests(mock).map((u) => [u.searchParams.get("retstart"), u.searchParams.get("retmax")]);

  it("cuts the pages of a relevance search from one block of 500 PMIDs, in a single request", async () => {
    const fetchMock = relevanceFetch(2000);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();

    expect((await client.esearch({ query: "x" })).pmids).toEqual(range(1, 10));
    expect(await client.esearch({ query: "x", page: 2 })).toEqual({ count: 2000, pmids: range(11, 20), more: true });
    // Pages of another size are cut from the same list.
    expect((await client.esearch({ query: "x", maxResults: 50, page: 10 })).pmids).toEqual(range(451, 500));
    const requests = esearchRequests(fetchMock);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get("retmax")).toBe("500");
    expect(requests[0]!.searchParams.has("retstart")).toBe(false);

    // Without a search cache, a page is cut from a request of its own.
    const uncached = quick({ searchTtlMs: 0 });
    expect((await uncached.esearch({ query: "x", page: 2 })).pmids).toEqual(range(11, 20));
  });

  it("extends the list with retstart for a page past the first block, and serves later pages from it", async () => {
    const fetchMock = relevanceFetch(2000);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const page = async (n: number) => (await client.esearch({ query: "x", maxResults: 50, page: n })).pmids;
    const requested = () => esearchRequests(fetchMock).map((u) => [u.searchParams.get("retstart"), u.searchParams.get("retmax")]);

    expect(await page(1)).toEqual(range(1, 50));
    expect(await page(11)).toEqual(range(501, 550));
    expect(requested()).toEqual([[null, "500"], ["500", "500"]]);
    expect(await page(12)).toEqual(range(551, 600));
    expect(await page(1)).toEqual(range(1, 50));
    expect(requested()).toHaveLength(2);
    expect(await page(21)).toEqual(range(1001, 1050));
    expect(requested()[2]).toEqual(["1000", "500"]);

    // A first request for a distant page takes every block up to it.
    const fresh = relevanceFetch(2000);
    vi.stubGlobal("fetch", fresh);
    expect((await quick().esearch({ query: "y", maxResults: 50, page: 11 })).pmids).toEqual(range(501, 550));
    expect(esearchRequests(fresh).map((u) => [u.searchParams.get("retstart"), u.searchParams.get("retmax")])).toEqual([[null, "1000"]]);
  });

  /** As {@link relevanceFetch}, but every block after the first leads with "3", a record the first one held. */
  const repeatingFetch = (count: number) =>
    vi.fn(async (input: string | URL | Request) => {
      const params = new URL(String(input)).searchParams;
      const start = Number(params.get("retstart") ?? 0);
      const length = Math.max(0, Math.min(Number(params.get("retmax")), count - start));
      return esearchOf(count, start === 0 ? range(1, length) : ["3", ...range(start + 1, start + length - 1)]);
    });

  it("drops a PMID an extending block repeats, as PubMed's relevance order drifts, so no page repeats one", async () => {
    const fetchMock = repeatingFetch(600);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const page = async (n: number) => (await client.esearch({ query: "x", maxResults: 50, page: n })).pmids;
    const seen: string[] = [];
    for (let n = 1; n <= 12; n++) seen.push(...(await page(n)));
    expect(seen).toEqual(range(1, 599));
    expect(esearchRequests(fetchMock)).toHaveLength(2);
    // The last page, and the one past it, are served again from the list, however often asked for.
    for (let i = 0; i < 3; i++) {
      expect(await page(12)).toEqual(range(551, 599));
      expect(await page(13)).toEqual([]);
    }
    expect(esearchRequests(fetchMock)).toHaveLength(2);
  });

  it("asks again for nothing at a block boundary after the block repeated a PMID", async () => {
    const fetchMock = repeatingFetch(2000);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const page = async (n: number) => (await client.esearch({ query: "x", maxResults: 50, page: n })).pmids;
    await page(10);
    for (let i = 0; i < 3; i++) expect(await page(20)).toEqual(range(951, 999));
    expect(requestedRanges(fetchMock)).toEqual([[null, "500"], ["500", "500"]]);

    // The next block starts where PubMed's order was taken to (1,000), not after the 999 PMIDs kept.
    await page(21);
    expect(requestedRanges(fetchMock)[2]).toEqual(["1000", "500"]);
  });

  it("extends a list once for calls made at the same time, so their pages follow one another", async () => {
    const fetchMock = relevanceFetch(2000, true);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const page = async (n: number) => (await client.esearch({ query: "x", maxResults: 50, page: n })).pmids;

    const first = await Promise.all([page(1), page(2), page(10)]);
    expect(first).toEqual([range(1, 50), range(51, 100), range(451, 500)]);
    expect(esearchRequests(fetchMock)).toHaveLength(1);

    // Calls reaching past the list wait for the one extending it, which serves them all.
    const later = await Promise.all([page(11), page(12), page(13)]);
    expect(esearchRequests(fetchMock)).toHaveLength(2);
    const all = [...first.flat(), ...later.flat()];
    expect(new Set(all).size).toBe(all.length);
    expect(later.map((p) => p.length)).toEqual([50, 50, 50]);
  });

  it("lets a call that waited for an extension that failed extend the list itself", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () =>
      calls++ === 0 ? new Response(JSON.stringify({ esearchresult: { ERROR: "boom" } }), { status: 200 }) : esearchOf(100, range(1, 100)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const [first, second] = await Promise.allSettled([client.esearch({ query: "x" }), client.esearch({ query: "x", page: 2 })]);
    expect(first.status).toBe("rejected");
    expect(second).toMatchObject({ status: "fulfilled", value: { pmids: range(11, 20) } });
    expect(esearchRequests(fetchMock)).toHaveLength(2);
  });

  it("says whether a page follows the one it returns", async () => {
    vi.stubGlobal("fetch", relevanceFetch(25));
    const client = quick();
    const more = async (input: Partial<SearchInput>) => (await client.esearch({ query: "x", ...input })).more;
    expect(await more({})).toBe(true);
    expect(await more({ page: 2 })).toBe(true);
    // Records 21 to 25 of 25.
    expect(await more({ page: 3 })).toBe(false);
    expect(await more({ maxResults: 25 })).toBe(false);
    expect(await more({ maxResults: 24 })).toBe(true);
  });

  it("returns no PMIDs and a warning for a page starting past PubMed's first 9,999 records", async () => {
    const fetchMock = relevanceFetch(20_000);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();

    const out = await client.esearch({ query: "x", maxResults: 50, page: 201 });
    expect(out).toEqual({ count: 20_000, pmids: [], more: false, warning: expect.stringContaining("first 9,999 records") });
    // Only the count is asked for.
    expect(esearchRequests(fetchMock).map((u) => u.searchParams.get("retmax"))).toEqual(["0"]);

    // With the search cached, its count is reused.
    await client.esearch({ query: "y", maxResults: 50 });
    expect(await client.esearch({ query: "y", maxResults: 50, page: 300 })).toMatchObject({ count: 20_000, pmids: [], warning: expect.any(String) });
    expect(esearchRequests(fetchMock)).toHaveLength(2);
  });

  it("serves the records up to the 9,999th, warning from the page that reaches it, and none from the next one", async () => {
    vi.stubGlobal("fetch", relevanceFetch(20_000));
    const client = quick();
    const before = await client.esearch({ query: "x", maxResults: 50, page: 199 });
    expect(before).toMatchObject({ pmids: range(9901, 9950), more: true });
    // Before the cap's own warning, the search is only said to be broad: the count, and that the rest can't be reached.
    expect(before.warning).toMatch(/^PubMed matched 20,000 records, so the query is broad: it serves only the first 9,999 of them/);
    // Page 200 of 50 starts at record 9,951: it holds the 49 records served.
    const last = await client.esearch({ query: "x", maxResults: 50, page: 200 });
    expect(last).toMatchObject({ pmids: range(9951, 9999), more: false, warning: expect.stringContaining("first 9,999 records") });
    // The cap's warning says the same, so the broad one gives way to it.
    expect(last.warning).not.toContain("PubMed matched");

    const edge = quick();
    expect(await edge.esearch({ query: "y", maxResults: 3, page: 3333 })).toMatchObject({ pmids: range(9997, 9999), warning: expect.any(String) });
    expect(await edge.esearch({ query: "y", maxResults: 3, page: 3334 })).toMatchObject({ pmids: [], warning: expect.any(String) });
  });

  it("has no warning for a search of 9,999 records or fewer, up to its last page", async () => {
    vi.stubGlobal("fetch", relevanceFetch(9999));
    const last = await quick().esearch({ query: "x", maxResults: 50, page: 200 });
    expect(last.pmids).toEqual(range(9951, 9999));
    expect(last).toMatchObject({ more: false });
    expect(last).not.toHaveProperty("warning");
  });

  it("doesn't warn about the 9,999 limit for a page past the end of a smaller search", async () => {
    const fetchMock = relevanceFetch(5_981);
    vi.stubGlobal("fetch", fetchMock);
    const out = await quick().esearch({ query: "x", maxResults: 1, page: 10_000 });
    expect(out).toEqual({ count: 5_981, pmids: [], more: false });
    // Only the count is asked for, as for a search that is capped.
    expect(esearchRequests(fetchMock).map((u) => u.searchParams.get("retmax"))).toEqual(["0"]);
  });

  /**
   * A PubMed whose `count` hits "1" … `count` were published in that order: the issue-date order lists the oldest first,
   * the date-added order the newest first, except that the newest, if `newestAt` is not 0, comes at that position.
   */
  const dateFetch = (count: number, newestAt = 0) =>
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("esummary.fcgi")) {
        const ids = url.searchParams.get("id")!.split(",");
        const docs = ids.map((id) => [id, { uid: id, title: id, pubdate: String(1000 + Number(id)) }]);
        return new Response(JSON.stringify({ result: { uids: ids, ...Object.fromEntries(docs) } }));
      }
      const added = range(1, count).reverse();
      if (newestAt > 0) added.splice(newestAt, 0, added.shift()!);
      const order = url.searchParams.get("sort") === "pub_date" ? range(1, count) : added;
      return esearchOf(count, order.slice(0, Number(url.searchParams.get("retmax"))));
    });
  const summaryRequests = (mock: { mock: { calls: unknown[][] } }): URL[] =>
    mock.mock.calls.map(([u]) => new URL(String(u))).filter((u) => u.pathname.endsWith("esummary.fcgi"));

  it('with sort "date", cuts the pages of a result the pool holds whole from one order', async () => {
    const fetchMock = dateFetch(25);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const page = async (n: number) => (await client.esearch({ query: "x", sort: "date", page: n })).pmids;

    expect(await page(1)).toEqual(range(16, 25).reverse());
    expect(await page(2)).toEqual(range(6, 15).reverse());
    expect(await page(3)).toEqual(range(1, 5).reverse());
    expect(esearchRequests(fetchMock)).toHaveLength(2);
  });

  it('with sort "date", pools more of each order for a page past the part of the pool that is final', async () => {
    const fetchMock = dateFetch(5000);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const page = async (n: number) => (await client.esearch({ query: "x", sort: "date", page: n })).pmids;
    const retmaxes = () => esearchRequests(fetchMock).map((u) => u.searchParams.get("retmax"));

    expect(await page(1)).toEqual(range(4991, 5000).reverse());
    // The first 100 of each order are final to 25 records, so page 2 (to record 20) needs no new request.
    expect(await page(2)).toEqual(range(4981, 4990).reverse());
    expect(retmaxes()).toEqual(["100", "100"]);
    // Page 3 reaches record 30, so 4 × 30 of each order are pooled, from 100 doubling to 200.
    expect(await page(3)).toEqual(range(4971, 4980).reverse());
    expect(retmaxes()).toEqual(["100", "100", "200", "200"]);
  });

  it('with sort "date", takes a pool of 800 or more PMIDs of each order as final to half of it', async () => {
    const fetchMock = dateFetch(5000);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const page = async (n: number) => (await client.esearch({ query: "x", sort: "date", maxResults: 50, page: n })).pmids;
    const retmaxes = () => esearchRequests(fetchMock).map((u) => u.searchParams.get("retmax"));

    // Record 400 is within the first half of 800; record 500 needs 1,600, where a quarter would have needed 3,200.
    expect(await page(8)).toEqual(range(4601, 4650).reverse());
    expect(retmaxes()).toEqual(["800", "800"]);
    expect(await page(10)).toEqual(range(4501, 4550).reverse());
    expect(retmaxes()).toEqual(["800", "800", "1600", "1600"]);
  });

  it('with sort "date", keeps the records served when a larger pool brings in a newer one, and summarizes none twice', async () => {
    // The newest record, 5000, is the 151st of the date-added order: outside the first pool of 100.
    const fetchMock = dateFetch(5000, 150);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const seen: string[] = [];
    for (let n = 1; n <= 6; n++) seen.push(...(await client.esearch({ query: "x", sort: "date", page: n })).pmids);

    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);
    // The records of the first pool's final quarter stay where they were; the newer one follows them.
    expect(seen.slice(0, 26)).toEqual([...range(4975, 4999).reverse(), "5000"]);
    // Pools of 100, 200 and 400 of each order, grown by doubling, not once per page.
    expect(esearchRequests(fetchMock).length).toBeLessThanOrEqual(6);
    // Only the PMIDs a pool adds are summarized: 200 + 200 + 400 of the 800 in the last pool.
    const summarized = summaryRequests(fetchMock).flatMap((u) => u.searchParams.get("id")!.split(","));
    expect(summarized).toHaveLength(800);
    expect(new Set(summarized).size).toBe(800);
  });

  it('with sort "date", pools once for pages requested at the same time', async () => {
    const fetchMock = dateFetch(5000);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const pages = await Promise.all([1, 2].map(async (n) => (await client.esearch({ query: "x", sort: "date", page: n })).pmids));
    expect(pages).toEqual([range(4991, 5000).reverse(), range(4981, 4990).reverse()]);
    expect(esearchRequests(fetchMock)).toHaveLength(2);
  });

  it('with sort "date", answers a page past the last record from the counts, without summarizing the pool', async () => {
    const fetchMock = dateFetch(676);
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    expect(await client.esearch({ query: "x", sort: "date", maxResults: 50, page: 70 })).toEqual({ count: 676, pmids: [], more: false });
    expect(esearchRequests(fetchMock)).toHaveLength(2);
    expect(summaryRequests(fetchMock)).toHaveLength(0);

    // Once the search is known, a page past its end sends nothing.
    await client.esearch({ query: "y", sort: "date" });
    const requests = fetchMock.mock.calls.length;
    expect((await client.esearch({ query: "y", sort: "date", maxResults: 50, page: 70 })).pmids).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(requests);
  });

  it('with sort "date", keeps the dates a failed call summarized, so the next one summarizes only the rest', async () => {
    const dates = dateFetch(5000);
    let summaries = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname.endsWith("esummary.fcgi") && ++summaries === 2 ? new Response("", { status: 400 }) : dates(input),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const search = () => client.esearch({ query: "x", sort: "date", maxResults: 50 });

    await expect(search()).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect((await search()).pmids).toEqual(range(4951, 5000).reverse());
    const batches = summaryRequests(fetchMock).map((u) => u.searchParams.get("id"));
    expect(batches).toHaveLength(3);
    expect(batches[2]).toBe(batches[1]);
  });

  it("waits out a 429 and retries, holding back the queue, instead of failing the call", async () => {
    vi.useFakeTimers();
    const responses = [tooMany("2"), esearchResponse(["1"]), esearchResponse(["2"])];
    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal("fetch", fetchMock);
    const client = new NcbiClient({ email: "test@example.com" });
    const first = client.esearch({ query: "x" });
    const second = client.esearch({ query: "y" });
    await vi.advanceTimersByTimeAsync(1000);
    // The second search waits behind the first one's retry.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toEqual({ count: 1, pmids: ["1"], more: false });
    expect(await second).toEqual({ count: 1, pmids: ["2"], more: false });
  });

  it("gives up with RATE_LIMIT after its retries, or at once when NCBI asks for a long wait", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => tooMany("2"));
    vi.stubGlobal("fetch", fetchMock);
    const client = new NcbiClient({ email: "test@example.com" });
    const pending = client.esearch({ query: "x" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({ code: "RATE_LIMIT", retryAfter: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockImplementation(async () => tooMany("60"));
    const long = client.esearch({ query: "y" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await long).toMatchObject({ code: "RATE_LIMIT", retryAfter: 60 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("keeps the PMCID esummary reports", async () => {
    const doc = {
      uid: "37968687",
      title: "The effects of creatine supplementation on cognitive performance",
      pubdate: "2023 Nov 15",
      articleids: [
        { idtype: "pubmed", value: "37968687" },
        { idtype: "pmc", value: "PMC10647179" },
        { idtype: "pmcid", value: "pmc-id: PMC10647179;" },
        { idtype: "doi", value: "10.1186/s12916-023-03146-5" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: { uids: ["37968687"], "37968687": doc } }), { status: 200 })));
    const out = await new NcbiClient({ email: "test@example.com" }).esummary(["37968687"]);
    expect(out.get("37968687")).toMatchObject({ pmcid: "PMC10647179", doi: "10.1186/s12916-023-03146-5" });
  });

  describe("correction links from esummary's references", () => {
    // The shapes esummary answered on 2026-11-16 for PMIDs 33247380 (retracted) and 27578231 (expression of concern), trimmed.
    const RETRACTED = {
      uid: "33247380",
      title: "Do Zinc Supplements Enhance the Clinical Efficacy of Hydroxychloroquine?: a Randomized, Multicenter Trial.",
      pubdate: "2020",
      pubtype: ["Journal Article", "Multicenter Study", "Randomized Controlled Trial", "Retracted Publication"],
      references: [{ refsource: "Biol Trace Elem Res. 2025 Jan;203(1):589. doi: 10.1007/s12011-024-04150-3.", reftype: "Retraction in", pmid: 38512453, note: "" }],
    };
    const CONCERN = {
      uid: "27578231",
      title: "Randomized controlled trial comparing ondansetron and placebo for the reduction of spinal anesthesia-induced hypotension during elective cesarean delivery in Egypt.",
      pubdate: "2016",
      pubtype: ["Journal Article", "Randomized Controlled Trial"],
      references: [{ refsource: "Int J Gynaecol Obstet. 2026 Sep 24. doi: 10.1002/ijgo.71386.", reftype: "Expression of concern in", pmid: 42781840, note: "" }],
    };
    const esummary = async (docs: object[]) => {
      const result: Record<string, unknown> = { uids: docs.map((d) => (d as { uid: string }).uid) };
      for (const doc of docs) result[(doc as { uid: string }).uid] = doc;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result }), { status: 200 })));
      return new NcbiClient({ email: "test@example.com" }).esummary(docs.map((d) => (d as { uid: string }).uid));
    };

    it("reads the retraction and the expression of concern, with the notice's PMID, as efetch's links are read", async () => {
      const out = await esummary([RETRACTED, CONCERN]);
      expect(out.get("33247380")?.corrections).toEqual([{ type: "RetractionIn", id: "38512453" }]);
      expect(out.get("27578231")?.corrections).toEqual([{ type: "ExpressionOfConcernIn", id: "42781840" }]);
      // The expression of concern is no publication type, so only the link flags the record.
      expect(classifyArticle(out.get("27578231")!).flags).toEqual(["expression-of-concern"]);
      expect(classifyArticle(out.get("33247380")!).flags).toContain("retracted");
    });

    it("names the five link types as efetch does, and drops the others", async () => {
      const ref = (reftype: string, pmid: number | string) => ({ refsource: "x", reftype, pmid, note: "" });
      const out = await esummary([
        {
          ...CONCERN,
          references: [
            ref("Retraction in", 1),
            ref("Expression of concern in", 2),
            ref("Erratum in", 3),
            ref("Update in", 4),
            ref("Update of", 5),
            ref("Comment in", 6),
            ref("Comment on", 7),
            ref("Erratum for", 8),
            ref("Retraction of", 9),
            ref("Republished in", 10),
          ],
        },
      ]);
      expect(out.get("27578231")?.corrections).toEqual([
        { type: "RetractionIn", id: "1" },
        { type: "ExpressionOfConcernIn", id: "2" },
        { type: "ErratumIn", id: "3" },
        { type: "UpdateIn", id: "4" },
        { type: "UpdateOf", id: "5" },
      ]);
      expect(CORRECTION_TYPES).toEqual(expect.arrayContaining(out.get("27578231")!.corrections!.map((c) => c.type)));
    });

    it("leaves out the id of a link to a record PubMed doesn't hold, which esummary gives as an empty string, and takes a PMID given as a string", async () => {
      const out = await esummary([
        { ...CONCERN, references: [{ refsource: "doi: 10.1101/2023.11.26.568741", reftype: "Update of", pmid: "", note: "" }, { reftype: "Erratum in", pmid: "42735829" }] },
      ]);
      expect(out.get("27578231")?.corrections).toEqual([{ type: "UpdateOf" }, { type: "ErratumIn", id: "42735829" }]);
    });

    it("has no corrections when the record has no references, or only others", async () => {
      const out = await esummary([
        { ...CONCERN, uid: "1", references: undefined },
        { ...CONCERN, uid: "2", references: [] },
        { ...CONCERN, uid: "3", references: [{ refsource: "x", reftype: "Comment in", pmid: 5, note: "" }] },
      ]);
      for (const pmid of ["1", "2", "3"]) expect(out.get(pmid), pmid).not.toHaveProperty("corrections");
    });

    it("leaves efetch's links in charge: they replace esummary's in a fetched record, and a record without any loses them", async () => {
      const efetch = (links: string) =>
        `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>27578231</PMID><Article><Abstract><AbstractText>Abstract.</AbstractText></Abstract></Article>${links}<MeshHeadingList><MeshHeading><DescriptorName>Humans</DescriptorName></MeshHeading></MeshHeadingList></MedlineCitation></PubmedArticle></PubmedArticleSet>`;
      const linked = '<CommentsCorrectionsList><CommentsCorrections RefType="ExpressionOfConcernIn"><PMID>42781841</PMID></CommentsCorrections></CommentsCorrectionsList>';
      for (const [xml, expected] of [[efetch(linked), [{ type: "ExpressionOfConcernIn", id: "42781841" }]], [efetch(""), undefined]] as const) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) =>
            String(url).includes("efetch.fcgi")
              ? new Response(xml, { status: 200 })
              : new Response(JSON.stringify({ result: { uids: ["27578231"], "27578231": CONCERN } }), { status: 200 }),
          ),
        );
        const out = await fetchPubMed({ ids: ["27578231"] }, new LRUBackend(), new NcbiClient({ email: "test@example.com" }));
        expect(out.articles[0]?.corrections).toEqual(expected);
        expect(out.articles[0]?.meshHeadings).toEqual(["Humans"]);
      }
    });

    it("shows the link of a record whose efetch failed, which is not cached, so that the next call asks efetch again", async () => {
      const cache = new LRUBackend();
      const fetchMock = vi.fn(async (url: string) =>
        String(url).includes("efetch.fcgi")
          ? new Response("", { status: 400 })
          : new Response(JSON.stringify({ result: { uids: ["27578231"], "27578231": CONCERN } }), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const client = new NcbiClient({ email: "test@example.com" });
      const first = await fetchPubMed({ ids: ["27578231"] }, cache, client);
      expect(first.articles[0]?.corrections).toEqual([{ type: "ExpressionOfConcernIn", id: "42781840" }]);
      expect(first.warnings).toEqual(["Some abstracts could not be fetched; those articles lack abstracts and MeSH headings."]);
      expect(cache.getSummary("27578231")).toBeNull();
    });
  });
});

describe("PubMedAdapter.search", () => {
  it("passes on the page's PMIDs, esearch's warning and whether a page follows", async () => {
    const esearch = vi.fn(
      async (_input: SearchInput): Promise<{ count: number; pmids: string[]; more: boolean; warning?: string }> => ({ count: 30_000, pmids: [], more: false, warning: "Past 9,999." }),
    );
    const adapter = new PubMedAdapter({ esearch } as unknown as NcbiClient);
    expect(await adapter.search({ query: "x", page: 201, maxResults: 50 })).toEqual({ count: 30_000, ids: [], warning: "Past 9,999.", more: false });
    expect(esearch).toHaveBeenCalledWith({ query: "x", page: 201, maxResults: 50 });

    esearch.mockResolvedValue({ count: 30_000, pmids: ["1"], more: true });
    expect((await adapter.search({ query: "x", page: 199, maxResults: 50 })).more).toBe(true);

    esearch.mockResolvedValue({ count: 2, pmids: ["1", "2"], more: false });
    expect(await adapter.search({ query: "x" })).toEqual({ count: 2, ids: ["1", "2"], more: false });
  });
});

describe("NcbiClient contact email", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** The query parameters of the client's first request. */
  const sentParams = async (client: NcbiClient): Promise<URLSearchParams> => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ esearchresult: { count: "0", idlist: [] } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await client.esearch({ query: "x" });
    return new URL(String((fetchMock.mock.calls[0] as unknown[])[0])).searchParams;
  };

  it("sends the user's NCBI_EMAIL with the tool name", async () => {
    vi.stubEnv("NCBI_EMAIL", "user@example.com");
    const params = await sentParams(new NcbiClient());
    expect(params.get("tool")).toBe("med-research-mcp");
    expect(params.get("email")).toBe("user@example.com");
  });

  it("sends the developer contact when NCBI_EMAIL is unset or blank", async () => {
    for (const value of [undefined, "", "  "]) {
      vi.stubEnv("NCBI_EMAIL", value);
      expect((await sentParams(new NcbiClient())).get("email")).toBe(PROJECT_CONTACT_EMAIL);
    }
  });

  it("prefers an email passed in code over NCBI_EMAIL", async () => {
    vi.stubEnv("NCBI_EMAIL", "user@example.com");
    expect((await sentParams(new NcbiClient({ email: "app@example.com" }))).get("email")).toBe("app@example.com");
  });

  it("sends no email when code passes a blank one", async () => {
    vi.stubEnv("NCBI_EMAIL", "user@example.com");
    expect((await sentParams(new NcbiClient({ email: "" }))).has("email")).toBe(false);
  });

  it("treats placeholders the MCP host left unfilled as unset", async () => {
    vi.stubEnv("NCBI_EMAIL", "${user_config.ncbiEmail}");
    vi.stubEnv("NCBI_API_KEY", "${user_config.ncbiApiKey}");
    const params = await sentParams(new NcbiClient());
    expect(params.get("email")).toBe(PROJECT_CONTACT_EMAIL);
    expect(params.has("api_key")).toBe(false);
  });

  it("sends no stand-in email with another tool name, since NCBI registers tool and email as a pair", async () => {
    vi.stubEnv("NCBI_EMAIL", undefined);
    const params = await sentParams(new NcbiClient({ tool: "other-app" }));
    expect(params.get("tool")).toBe("other-app");
    expect(params.has("email")).toBe(false);
  });
});

// A search over 10,000 records also says that it is broad, ahead of the warnings about its terms (see tests/pubmed-query-errors.test.ts).
// The tests of those leave it out, as several of them use the real counts of the queries they stand for.
const withoutBroad = (warning: string | undefined): string | undefined =>
  warning?.replace(/^PubMed matched [\d,]+ records, so the query is broad:.*?a studyTypes filter\. ?/, "") || undefined;

// esearch reports a term found in no record under errorlist.phrasesnotfound (checked live 2026-11-16, see the comment
// on UnknownTerms in ncbi/unknown-terms.ts): in a query of plain words it drops the word, in a quoted, tagged or ANDed one it keeps it.
describe("esearch: words that no record contains", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** An esearch answer as the live API shaped them: the terms it found nowhere, and the query it ran. */
  const answer = (count: number, notFound: string[], translation: string): Response =>
    new Response(
      JSON.stringify({
        esearchresult: {
          count: String(count),
          idlist: count > 0 ? ["1", "2"] : [],
          querytranslation: translation,
          errorlist: { phrasesnotfound: notFound, fieldsnotfound: [] },
        },
      }),
      { status: 200 },
    );
  const quick = () => new NcbiClient({ email: "test@example.com", apiKey: "test-key" });

  it("warns that a word was left out of a plain query, whose records come from the rest of it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(71644, ["qzxvbnmk"], '"sleep apnoea"[All Fields] OR "sleep apnea"[All Fields]')));
    const out = await quick().esearch({ query: "sleep apnea qzxvbnmk" });
    expect(out.count).toBe(71644);
    expect(withoutBroad(out.warning)).toBe('PubMed ignored "qzxvbnmk": no record contains it, so it searched without it.');
  });

  it("names the words, also when the rest of the query found nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(0, ["qzxvbnmk", "wrtyplkj"], '"vitamin"[All Fields] AND "tirzepatide"[All Fields]')));
    const out = await quick().esearch({ query: "vitamin tirzepatide qzxvbnmk wrtyplkj" });
    expect(out.warning).toBe('PubMed ignored "qzxvbnmk" and "wrtyplkj": no record contains them, so it searched without them.');
  });

  it("names the term that blocks a search that kept it, when the search found nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(0, ["fooxx"], "sleep apnea fooxx[tiab]")));
    expect((await quick().esearch({ query: "sleep apnea fooxx[tiab]" })).warning).toBe('No PubMed record contains "fooxx".');
    vi.stubGlobal("fetch", vi.fn(async () => answer(0, ["qzxvbnmk", "wrtyplkj"], "qzxvbnmk wrtyplkj")));
    expect((await quick().esearch({ query: "qzxvbnmk wrtyplkj" })).warning).toBe('No PubMed record contains "qzxvbnmk" or "wrtyplkj".');
  });

  it("says nothing of a kept term in a search that found records (a NOT operand), or without the query it ran", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(38542, ["qzxvbnmk"], "metformin NOT qzxvbnmk")));
    expect(withoutBroad((await quick().esearch({ query: "metformin NOT qzxvbnmk" })).warning)).toBeUndefined();
    // No querytranslation: whether the term was left out is unknown.
    const bare = { esearchresult: { count: "5", idlist: ["1"], errorlist: { phrasesnotfound: ["x"] } } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(bare), { status: 200 })));
    expect(await quick().esearch({ query: "y x" })).not.toHaveProperty("warning");
  });

  it("keeps the warning on a repeated search, and next to the cap warning", async () => {
    const fetchMock = vi.fn(async () => answer(20_000, ["qzxvbnmk"], '"sleep"[All Fields]'));
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const sentence = 'PubMed ignored "qzxvbnmk": no record contains it, so it searched without it.';
    expect(withoutBroad((await client.esearch({ query: "sleep qzxvbnmk" })).warning)).toBe(sentence);
    expect(withoutBroad((await client.esearch({ query: "sleep qzxvbnmk" })).warning)).toBe(sentence);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const capped = await client.esearch({ query: "sleep qzxvbnmk", maxResults: 50, page: 200 });
    expect(capped.warning).toMatch(/^PubMed serves only the first 9,999 records .* PubMed ignored "qzxvbnmk"/);
  });

  it("reaches the adapter's result and the standalone search's warnings", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(0, ["fooxx"], "sleep apnea fooxx[tiab]")));
    expect(await new PubMedAdapter(quick()).search({ query: "sleep apnea fooxx[tiab]" })).toMatchObject({
      count: 0,
      warning: 'No PubMed record contains "fooxx".',
    });
    const out = await searchPubMed({ query: "sleep apnea fooxx[tiab]" }, new LRUBackend(), quick());
    expect(out.warnings).toContain('No PubMed record contains "fooxx".');
  });
});

// A quoted term esearch can't find is reported under warninglist.quotedphrasesnotfound, with its quotes and its field tag
// (checked live 2026-11-16, see the comment on UnknownTerms in ncbi/unknown-terms.ts). The answers below are those it returned, trimmed to
// the fields the client reads; `phrasesignored` was empty in all of them.
describe("esearch: quoted terms that no record contains", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const noItems = ["No items found."];
  const answer = (count: number, translation: string, quoted: string[], outputmessages: string[] = [], errorlist?: { phrasesnotfound: string[] }): Response =>
    new Response(
      JSON.stringify({
        esearchresult: {
          count: String(count),
          idlist: count > 0 ? ["1", "2"] : [],
          querytranslation: translation,
          ...(errorlist ? { errorlist: { ...errorlist, fieldsnotfound: [] } } : {}),
          warninglist: { phrasesignored: [], quotedphrasesnotfound: quoted, outputmessages },
        },
      }),
      { status: 200 },
    );
  // The counts of "sleep qzxvbnmk" (373,649) and "COVID-19" (495,549) are served too: a broad query is never refused.
  const quick = () => new NcbiClient({ email: "test@example.com", apiKey: "test-key" });
  const warningOf = async (query: string, response: Response): Promise<string | undefined> => {
    vi.stubGlobal("fetch", vi.fn(async () => response.clone()));
    return withoutBroad((await quick().esearch({ query })).warning);
  };

  // "sleep" and its variants, as esearch expanded the word in the answers for `"sleep qzxvbnmk"` and the phrases of three known words.
  const SLEEP = '"sleep"[MeSH Terms] OR "sleep"[All Fields] OR "sleeping"[All Fields] OR "sleeps"[All Fields] OR "sleep s"[All Fields]';
  const APNEA = '"apnea"[MeSH Terms] OR "apnea"[All Fields] OR "apneas"[All Fields] OR "apnoeas"[All Fields] OR "apnoea"[All Fields]';
  const TIRZEPATIDE = '"tirzepatide"[Supplementary Concept] OR "tirzepatide"[All Fields] OR "tirzepatide"[MeSH Terms]';

  it("names a quoted word that stays in the query and leaves nothing, without its quotes", async () => {
    const out = 'No PubMed record contains "qzxvbnmk".';
    expect(await warningOf('"qzxvbnmk"', answer(0, '"qzxvbnmk"', ['"qzxvbnmk"'], noItems))).toBe(out);
    // Beside known words, which esearch leaves untranslated when the quoted word finds nothing.
    expect(await warningOf('sleep apnea "qzxvbnmk"', answer(0, 'sleep apnea "qzxvbnmk"', ['"qzxvbnmk"'], noItems))).toBe(out);
    // With a field tag, which esearch reports too, and the client leaves out of the name.
    expect(await warningOf('"qzxvbnmk"[tiab]', answer(0, '"qzxvbnmk"[tiab]', ['"qzxvbnmk"[tiab]'], noItems))).toBe(out);
    expect(await warningOf('"qzxvbnmk" "wrtyplkj"', answer(0, '"qzxvbnmk" "wrtyplkj"', ['"qzxvbnmk"', '"wrtyplkj"'], noItems))).toBe(
      'No PubMed record contains "qzxvbnmk" or "wrtyplkj".',
    );
    // A quoted phrase of unknown words, and a tagged phrase of known words that no record has in the field.
    expect(await warningOf('"qzxvbnmk wrtyplkj"', answer(0, '"qzxvbnmk wrtyplkj"', ['"qzxvbnmk wrtyplkj"'], noItems))).toBe('No PubMed record contains "qzxvbnmk wrtyplkj".');
    expect(await warningOf('"apnea tirzepatide sleep"[tiab]', answer(0, '"apnea tirzepatide sleep"[tiab]', ['"apnea tirzepatide sleep"[tiab]'], noItems))).toBe(
      'No PubMed record contains "apnea tirzepatide sleep".',
    );
  });

  it("says nothing of a quoted term that stays in a search that found records (a NOT operand)", async () => {
    const response = answer(71648, 'sleep apnea NOT "qzxvbnmk"', ['"qzxvbnmk"']);
    vi.stubGlobal("fetch", vi.fn(async () => response.clone()));
    expect(withoutBroad((await quick().esearch({ query: 'sleep apnea NOT "qzxvbnmk"' })).warning)).toBeUndefined();
  });

  it("says that a quoted phrase PubMed has no phrase for was searched as its words, whatever the count", async () => {
    const separately = 'PubMed has no phrase "apnea tirzepatide sleep", so it searched the words separately: a record need not hold them together.';
    expect(await warningOf('"apnea tirzepatide sleep"', answer(173, `(${APNEA}) AND (${TIRZEPATIDE}) AND (${SLEEP})`, ['"apnea tirzepatide sleep"']))).toBe(separately);
    // Here esearch also dropped the word no record contains (its translation is "sleep" alone), which the reported phrase doesn't say.
    expect(await warningOf('"sleep qzxvbnmk"', answer(373649, SLEEP, ['"sleep qzxvbnmk"']))).toBe(
      'PubMed has no phrase "sleep qzxvbnmk", so it searched the words separately: a record need not hold them together.',
    );
    // The words, searched on their own, can find nothing too: the sentence is still what happened.
    expect(await warningOf('"apnea tirzepatide sleep"', answer(0, `(${APNEA}) AND (${TIRZEPATIDE}) AND (${SLEEP})`, ['"apnea tirzepatide sleep"'], noItems))).toBe(separately);
    // Two phrases are named in one sentence.
    expect(await warningOf('"a b" "c d"', answer(5, "(a) AND (b) AND (c) AND (d)", ['"a b"', '"c d"']))).toBe(
      'PubMed has no phrase "a b" or "c d", so it searched the words separately: a record need not hold them together.',
    );
  });

  it("names a term that both lists report once", async () => {
    const response = answer(0, 'qzxvbnmk "qzxvbnmk"', ['"qzxvbnmk"'], noItems, { phrasesnotfound: ["qzxvbnmk"] });
    expect(await warningOf('qzxvbnmk "qzxvbnmk"', response)).toBe('No PubMed record contains "qzxvbnmk".');
    // Whatever the case it is written in.
    expect(await warningOf('QZXVBNMK "qzxvbnmk"', answer(0, 'QZXVBNMK "qzxvbnmk"', ['"qzxvbnmk"'], noItems, { phrasesnotfound: ["QZXVBNMK"] }))).toBe(
      'No PubMed record contains "QZXVBNMK".',
    );
    // A tagged plain word has only the first list, and an empty second one.
    expect(await warningOf("qzxvbnmk[tiab]", answer(0, "qzxvbnmk[tiab]", [], noItems, { phrasesnotfound: ["qzxvbnmk"] }))).toBe('No PubMed record contains "qzxvbnmk".');
  });

  it("says each thing once, in the order ignored, searched as words, blocking", async () => {
    // Not an answer seen live: one the two lists could give together.
    const response = answer(0, '"sleep"[All Fields] AND "x"[All Fields] AND "y"[All Fields] AND "zzzz"', ['"x y"', '"zzzz"'], noItems, { phrasesnotfound: ["qzxvbnmk"] });
    expect(await warningOf('sleep qzxvbnmk "x y" "zzzz"', response)).toBe(
      'PubMed ignored "qzxvbnmk": no record contains it, so it searched without it. ' +
        'PubMed has no phrase "x y", so it searched the words separately: a record need not hold them together. ' +
        'No PubMed record contains "zzzz".',
    );
  });

  it("reports nothing for the quoted terms of real queries, which esearch leaves without a warninglist", async () => {
    const real: [string, number, string][] = [
      ['"sleep apnea"', 66630, '"sleep apnea"[All Fields]'],
      ['"BRCA1"', 26313, '"BRCA1"[All Fields]'],
      ['"COVID-19"', 495549, '"COVID-19"[All Fields]'],
      ['"vitamin D3"', 13814, '"vitamin D3"[All Fields]'],
      ['"hs-CRP"', 10481, '"hs-CRP"[All Fields]'],
      ['"sleep apnea"[tiab]', 50996, '"sleep apnea"[Title/Abstract]'],
      ['"Kreider R"[au]', 36, '"Kreider R"[Author]'],
      ['"intranasal corticosteroid*"[tiab]', 1356, '"intranasal corticosteroid*"[Title/Abstract]'],
    ];
    for (const [query, count, translation] of real) {
      const bare = { esearchresult: { count: String(count), idlist: ["1"], querytranslation: translation } };
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(bare), { status: 200 })));
      expect(withoutBroad((await quick().esearch({ query })).warning), query).toBeUndefined();
    }
    // Lists that are there and empty say nothing either, nor does a list without the query it ran.
    expect(await warningOf('"sleep apnea"', answer(66630, '"sleep apnea"[All Fields]', []))).toBeUndefined();
    const untranslated = { esearchresult: { count: "5", idlist: ["1"], warninglist: { quotedphrasesnotfound: ['"x y"'] } } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(untranslated), { status: 200 })));
    expect(await quick().esearch({ query: '"x y"' })).not.toHaveProperty("warning");
  });

  it("keeps the sentence on a repeated search", async () => {
    const response = answer(173, `(${APNEA}) AND (${TIRZEPATIDE}) AND (${SLEEP})`, ['"apnea tirzepatide sleep"']);
    const fetchMock = vi.fn(async () => response.clone());
    vi.stubGlobal("fetch", fetchMock);
    const client = quick();
    const first = await client.esearch({ query: '"apnea tirzepatide sleep"' });
    const again = await client.esearch({ query: '"apnea tirzepatide sleep"' });
    expect(first.warning).toMatch(/^PubMed has no phrase "apnea tirzepatide sleep"/);
    expect(again.warning).toBe(first.warning);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
