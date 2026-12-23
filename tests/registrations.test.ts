import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LRUBackend } from "../src/core/cache";
import { classifyArticle } from "../src/core/grader";
import { applyEfetch, parseEfetch } from "../src/core/ncbi/efetch";
import { NcbiClient } from "../src/core/pubmed";
import { mergeDuplicate } from "../src/core/search/dedupe";
import type { Article } from "../src/core/types";
import { createServer } from "../src/mcp/server";

/** Article.registrations: the trial registry numbers of efetch's DataBankList, from the XML to what the tools print. */

/** One DataBank element, as efetch nests it. */
const bank = (name: string, ...numbers: string[]): string =>
  `<DataBank><DataBankName>${name}</DataBankName><AccessionNumberList>${numbers
    .map((n) => `<AccessionNumber>${n}</AccessionNumber>`)
    .join("")}</AccessionNumberList></DataBank>`;

/** An efetch answer for one record with these data banks. */
const efetchXml = (pmid: string, ...banks: string[]): string =>
  `<?xml version="1.0" ?><PubmedArticleSet><PubmedArticle><MedlineCitation><PMID Version="1">${pmid}</PMID><Article>` +
  `<Abstract><AbstractText>A randomized trial.</AbstractText></Abstract>` +
  (banks.length > 0 ? `<DataBankList CompleteYN="Y">${banks.join("")}</DataBankList>` : "") +
  `<PublicationTypeList><PublicationType UI="D016449">Randomized Controlled Trial</PublicationType></PublicationTypeList>` +
  `</Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`;

const read = (...banks: string[]) => parseEfetch(efetchXml("1", ...banks)).get("1")!.registrations;

// As efetch returns it for PMID 38912654 (2026-12-23).
const NCT = { registry: "ClinicalTrials.gov", id: "NCT05412004" };

describe("parseEfetch: trial registrations", () => {
  it("reads a single data bank with a single number", () => {
    expect(read(bank("ClinicalTrials.gov", NCT.id))).toEqual([NCT]);
  });

  it("reads several data banks and numbers, each once, leaving out the repositories NLM lists besides the registries", () => {
    expect(
      read(
        bank("GENBANK", "AB000001"),
        bank("ClinicalTrials.gov", "NCT00000001", "NCT00000002", "NCT00000001"),
        bank("GEO", "GSE1"),
        bank("ISRCTN", "ISRCTN00000001"),
        bank("Dryad", "10.5061/dryad.1"),
        bank("ClinicalTrials.gov", "NCT00000002"),
      ),
    ).toEqual([
      { registry: "ClinicalTrials.gov", id: "NCT00000001" },
      { registry: "ClinicalTrials.gov", id: "NCT00000002" },
      { registry: "ISRCTN", id: "ISRCTN00000001" },
    ]);
  });

  it("knows every registry of NLM's first table, whatever the case, and gives NLM's spelling", () => {
    const names = [
      "ANZCTR", "ChiCTR", "CRiS", "ClinicalTrials.gov", "CTRI", "DRKS", "EudraCT", "IRCT", "ISRCTN", "JapicCTI",
      "JMACCT", "JPRN", "NTR", "PACTR", "ReBec", "REPEC", "RPCEC", "SLCTR", "TCTR", "UMIN CTR",
    ];
    for (const spell of [(n: string) => n.toLowerCase(), (n: string) => n.toUpperCase()]) {
      expect(read(...names.map((name) => bank(spell(name), "X1"))).map((r) => r.registry)).toEqual(names);
    }
  });

  it("keeps each number as the string PubMed wrote, leading zeros included", () => {
    expect(read(bank("ISRCTN", "00123456"), bank("EudraCT", "2000-000001-01", "0012e3")).map((r) => r.id)).toEqual([
      "00123456",
      "2000-000001-01",
      "0012e3",
    ]);
  });

  it("is empty for a record with no list, with repositories only, or with a registry that names no number", () => {
    expect(read()).toEqual([]);
    expect(read(bank("GENBANK", "AB000001"), bank("figshare", "1"))).toEqual([]);
    expect(read(bank("ClinicalTrials.gov"), "<DataBank><DataBankName>ISRCTN</DataBankName></DataBank>", bank("DRKS", ""))).toEqual([]);
  });
});

describe("applyEfetch: registrations", () => {
  const summary = (): Article => ({ id: "1", title: "t", authors: [], journal: "j", pubDate: "2024", publicationTypes: [], registrations: [{ registry: "DRKS", id: "old" }] });
  const data = (banks: string[]) => parseEfetch(efetchXml("1", ...banks)).get("1")!;

  it("replaces the summary's, and removes them from a record efetch names none for", () => {
    const article = summary();
    applyEfetch(article, data([bank("ClinicalTrials.gov", NCT.id)]));
    expect(article.registrations).toEqual([NCT]);
    applyEfetch(article, data([]));
    expect(article).not.toHaveProperty("registrations");
  });
});

describe("mergeDuplicate: registrations", () => {
  const copy = (extra: Partial<Article> = {}) =>
    classifyArticle({ id: "1", title: "t", authors: [], journal: "j", pubDate: "2024", publicationTypes: [], ...extra });

  it("gives the kept copy those of the other when it has none, whichever comes first", () => {
    const europepmc = copy({ database: "europepmc", publicationTypes: ["Randomized Controlled Trial"] });
    const pubmed = copy({ registrations: [NCT] });
    for (const merged of [mergeDuplicate(europepmc, pubmed), mergeDuplicate(pubmed, europepmc)]) {
      expect(merged).toMatchObject({ database: "europepmc", registrations: [NCT] });
    }
  });

  it("keeps the kept copy's own", () => {
    const first = copy({ registrations: [NCT] });
    expect(mergeDuplicate(first, copy({ registrations: [{ registry: "ISRCTN", id: "ISRCTN00000001" }] }))).toBe(first);
  });
});

describe("registrations in the literature tools", () => {
  it("literature_search and literature_fetch print them, from the efetch answer and from the cache", async () => {
    const xml = efetchXml("38912654", bank("ClinicalTrials.gov", NCT.id));
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("esummary.fcgi")) {
        return new Response(JSON.stringify({ result: { uids: ["38912654"], "38912654": { uid: "38912654", title: "A trial", pubdate: "2024" } } }));
      }
      if (path.endsWith("efetch.fcgi")) return new Response(xml);
      return new Response(JSON.stringify({ esearchresult: { count: "1", idlist: ["38912654"] } }));
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const server = createServer({ cache: new LRUBackend(), ncbi: new NcbiClient({ email: "test@example.com", apiKey: "test-key" }) });
      const client = new Client({ name: "test", version: "0.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      const registrations = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBeFalsy();
        return (JSON.parse((result.content as { text: string }[])[0]!.text) as { articles: Article[] }).articles[0]!.registrations;
      };

      expect(await registrations("literature_search", { query: "apnea" })).toEqual([NCT]);
      const asked = fetchMock.mock.calls.length;
      expect(await registrations("literature_fetch", { ids: ["38912654"], database: "pubmed" })).toEqual([NCT]);
      expect(fetchMock.mock.calls.length).toBe(asked);
      await client.close();
      await server.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
