import { describe, it, expect } from "vitest";
import { correctionLink, LINK_TYPES } from "../src/core/adapters/corrections";
import { adaptersFor, getAdapter, getAdapters } from "../src/core/adapters/registry";
import { CAP_WARNING, ESEARCH_LIMIT, pageWarning, parseEsearch, planEsearch } from "../src/core/ncbi/esearch";
import { parseEsummary } from "../src/core/ncbi/esummary";
import { parseJson } from "../src/core/request";

describe("parseJson", () => {
  it("reads a JSON body", () => {
    expect(parseJson<{ a: number }>('{"a":1}', "esearch")).toEqual({ a: 1 });
  });

  it("throws PARSE_FAILURE for a body that isn't JSON", () => {
    expect(() => parseJson("<html>", "esearch")).toThrowError(expect.objectContaining({ code: "PARSE_FAILURE" }));
  });
});

describe("correction links", () => {
  it("names a link of a record only when the database gives a notice id", () => {
    expect(correctionLink("RetractionIn", "123")).toEqual({ type: "RetractionIn", id: "123" });
    expect(correctionLink("ErratumIn", undefined)).toEqual({ type: "ErratumIn" });
    expect(correctionLink("UpdateOf", "")).toEqual({ type: "UpdateOf" });
  });

  it("reads the five link types as lower-case names, and nothing else, not even a property of Object", () => {
    expect([...LINK_TYPES.keys()]).toEqual(["retraction in", "expression of concern in", "erratum in", "update in", "update of"]);
    expect(LINK_TYPES.get("comment in")).toBeUndefined();
    expect(LINK_TYPES.get("constructor")).toBeUndefined();
  });
});

describe("planEsearch", () => {
  it("sends a plain query as it is, sorted by relevance", () => {
    const plan = planEsearch({ query: "creatine" })!;
    expect(plan.params.get("term")).toBe("creatine");
    expect(plan.params.get("sort")).toBe("relevance");
    expect(plan.byDate).toBe(false);
    expect(plan.key).toBe(plan.params.toString());
    expect(plan.filterTypes).toEqual([]);
  });

  it("gives an open end of a dateRange a bound that every record is within, as esearch ignores a lone one", () => {
    const from = planEsearch({ query: "creatine", dateRange: { from: "2025-03" } })!;
    expect([from.params.get("datetype"), from.params.get("mindate"), from.params.get("maxdate")]).toEqual(["pdat", "2025/03", "3000"]);
    const to = planEsearch({ query: "creatine", dateRange: { to: "2005" } })!;
    expect([to.params.get("mindate"), to.params.get("maxdate")]).toEqual(["1000", "2005"]);
  });

  it("leaves the sort out of a date search, which pools two orders, and tells it apart by its key", () => {
    const relevance = planEsearch({ query: "creatine" })!;
    const byDate = planEsearch({ query: "creatine", sort: "date" })!;
    expect(byDate.byDate).toBe(true);
    expect(byDate.params.has("sort")).toBe(false);
    expect(byDate.key.endsWith("&order=first-published")).toBe(true);
    expect(byDate.key).not.toBe(relevance.key);
  });

  it("asks for nothing when the design filter can keep no record", () => {
    expect(planEsearch({ query: "creatine", studyTypes: ["cohort"] })).toBeUndefined();
  });

  it("narrows the term to the types a filter keeps, and lists them as the server's own phrases", () => {
    const plan = planEsearch({ query: "creatine", studyTypes: ["randomized-controlled-trial"] })!;
    expect(plan.params.get("term")).toMatch(/^\(creatine\) AND \(.*"Randomized Controlled Trial"\[pt\].*\)/);
    expect(plan.filterTypes).toContain("Randomized Controlled Trial");
  });
});

describe("pageWarning", () => {
  const plan = planEsearch({ query: "creatine" })!;

  it("says nothing of a search of a size that is served whole", () => {
    expect(pageWarning({ count: 500 }, { offset: 0, size: 10 }, plan, "creatine")).toBeUndefined();
  });

  it("names the count of a broad search on the pages before the cap, and the cap on the page that reaches it", () => {
    expect(pageWarning({ count: 25_000 }, { offset: 0, size: 10 }, plan, "creatine")).toMatch(/^PubMed matched 25,000 records, so the query is broad/);
    expect(pageWarning({ count: 25_000 }, { offset: ESEARCH_LIMIT - 10, size: 10 }, plan, "creatine")).toBe(CAP_WARNING);
  });

  it("names a word that no record contains, but not a phrase that the filter put in the term itself", () => {
    const unknown = { ignored: ["qzxvb", "Randomized Controlled Trial"], blocking: [], asWords: [] };
    const filtered = planEsearch({ query: "creatine", studyTypes: ["randomized-controlled-trial"] })!;
    expect(pageWarning({ count: 50, unknown }, { offset: 0, size: 10 }, filtered, "creatine")).toBe('PubMed ignored "qzxvb": no record contains it, so it searched without it.');
  });
});

describe("parseEsearch", () => {
  it("reads the count and the PMIDs", () => {
    expect(parseEsearch(JSON.stringify({ esearchresult: { count: "3", idlist: ["1", "2", "3"] } }))).toEqual({ count: 3, pmids: ["1", "2", "3"] });
  });

  it("reads a response with no count as an empty search", () => {
    expect(parseEsearch("{}")).toEqual({ count: 0, pmids: [] });
  });

  it("refuses a term it can't read as INVALID_INPUT, and any other error as PARSE_FAILURE", () => {
    const empty = JSON.stringify({ esearchresult: { ERROR: "Search Backend failed: Status: 500. Details: Empty Term in the request" } });
    expect(() => parseEsearch(empty)).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() => parseEsearch(JSON.stringify({ ERROR: "Rate limited" }))).toThrowError(expect.objectContaining({ code: "PARSE_FAILURE" }));
    expect(() => parseEsearch("not json")).toThrowError(expect.objectContaining({ code: "PARSE_FAILURE" }));
  });
});

describe("parseEsummary", () => {
  const body = JSON.stringify({
    result: {
      uids: ["1", "2"],
      "1": { uid: "1", title: "A title.", pubdate: "2024", references: [{ reftype: "Retraction in", pmid: 9 }, { reftype: "Erratum in", pmid: "" }, { reftype: "constructor", pmid: 3 }, { reftype: "Comment in", pmid: 4 }] },
      "2": { uid: "2", error: "cannot get document summary" },
    },
  });

  it("leaves a PMID that NCBI holds no record for out of the result", () => {
    expect([...parseEsummary(body, ["1", "2", "3"]).keys()]).toEqual(["1"]);
  });

  it("takes only the keys of the result as records, not what an object inherits", () => {
    expect(parseEsummary(body, ["constructor", "toString"]).size).toBe(0);
  });

  it("keeps the correction links it knows, with a notice id only for a PMID", () => {
    expect(parseEsummary(body, ["1"]).get("1")!.corrections).toEqual([{ type: "RetractionIn", id: "9" }, { type: "ErratumIn" }]);
  });

  it("returns nothing for a response without a result", () => {
    expect(parseEsummary("{}", ["1"]).size).toBe(0);
  });
});

describe("registry lookups", () => {
  it("knows no database by the name of a property of Object", () => {
    expect(getAdapter("constructor")).toBeUndefined();
    expect(getAdapters(["constructor", "pubmed"]).map((a) => a.id)).toEqual(["pubmed"]);
    expect(() => adaptersFor("toString")).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});
