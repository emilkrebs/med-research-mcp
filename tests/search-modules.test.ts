import { describe, it, expect } from "vitest";
import { classifyArticle, keepsDesign } from "../src/core/grader";
import { capAbstract } from "../src/core/search/abstract";
import { dedupeRecords } from "../src/core/search/dedupe";
import { probeWords } from "../src/core/search/probe";
import { pastLastPageWarning, presentWarnings, zeroResultWarning } from "../src/core/search/warnings";
import type { Article, GradedArticle } from "../src/core/types";

const article = (overrides: Partial<Article> = {}): Article => ({
  id: "1",
  title: "A title",
  authors: [],
  journal: "J",
  pubDate: "2020",
  publicationTypes: [],
  ...overrides,
});
const graded = (overrides: Partial<Article> = {}): GradedArticle => classifyArticle(article(overrides));

describe("keepsDesign — the studyTypes / minDesignTier filter as a predicate", () => {
  const rct = graded({ publicationTypes: ["Randomized Controlled Trial"] });
  const review = graded({ publicationTypes: ["Review"] });
  const unknown = graded();

  it("keeps everything, unrated records included, when there is no filter", () => {
    for (const filter of [keepsDesign(), keepsDesign([]), keepsDesign(undefined, 0)]) {
      expect([rct, review, unknown].filter(filter)).toEqual([rct, review, unknown]);
    }
  });

  it("drops the records below minDesignTier, and every unrated one", () => {
    expect([rct, review, unknown].filter(keepsDesign(undefined, 4))).toEqual([rct]);
    expect([rct, review, unknown].filter(keepsDesign(undefined, 1))).toEqual([rct, review]);
  });

  it("keeps only the listed study types, and applies both limits together", () => {
    expect([rct, review, unknown].filter(keepsDesign(["unknown", "review"]))).toEqual([review, unknown]);
    expect([rct, review, unknown].filter(keepsDesign(["unknown", "review"], 1))).toEqual([review]);
  });
});

describe("presentWarnings", () => {
  it("keeps the warnings that exist, in order", () => {
    expect(presentWarnings("a", undefined, "b", undefined)).toEqual(["a", "b"]);
    expect(presentWarnings(undefined)).toEqual([]);
  });
});

describe("zeroResultWarning", () => {
  it("is the probes' own warning when they had one", () => {
    expect(zeroResultWarning({ query: "a b", dateRange: { from: "2020" } }, "from the probes", 2)).toBe("from the probes");
  });

  it("names the dateRange as written, and whether the query has one word", () => {
    expect(zeroResultWarning({ query: "apnea", dateRange: { from: "2020", to: "2021" } }, undefined, 1)).toContain(
      'within dateRange 2020 to 2021. This is not evidence of absence: retry without the dateRange, or with a synonym.',
    );
    expect(zeroResultWarning({ query: "sleep apnea", dateRange: { to: "2021" } }, undefined, 1)).toContain(
      "within dateRange up to 2021. This is not evidence of absence: retry without the dateRange, or with fewer keywords.",
    );
  });

  it("is none for a design filter, which explains the zero by itself", () => {
    expect(zeroResultWarning({ query: "apnea", studyTypes: ["randomized-controlled-trial"] }, undefined, 1)).toBeUndefined();
    expect(zeroResultWarning({ query: "apnea", minDesignTier: 2 }, undefined, 1)).toBeUndefined();
  });

  it("suggests another database only when one was searched", () => {
    expect(zeroResultWarning({ query: "apnea" }, undefined, 1)).toContain(", or another database.");
    expect(zeroResultWarning({ query: "apnea" }, undefined, 2)).not.toContain("another database");
    expect(zeroResultWarning({ query: "sleep apnea" }, undefined, 1)).toContain("No record matched every term of the query");
  });
});

describe("pastLastPageWarning", () => {
  it("says which databases are meant", () => {
    expect(pastLastPageWarning(3, false)).toBe("Page 3 is past the last result: the databases searched have no more records for this query.");
    expect(pastLastPageWarning(3, true)).toContain("the databases that answered have no more records");
  });
});

describe("probeWords", () => {
  it("returns the distinct words of a query of 2 to 5 plain words", () => {
    expect(probeWords("sleep apnea")).toEqual(["sleep", "apnea"]);
    expect(probeWords("  a b c d e ")).toEqual(["a", "b", "c", "d", "e"]);
    expect(probeWords("Zinc zinc cold")).toEqual(["Zinc", "cold"]);
  });

  it("is undefined for any other query", () => {
    for (const query of ["apnea", "a b c d e f", "a AND b", "a OR b", "NOT a", '"sleep apnea"', "(a b)", "a[tiab] b", "au:smith b", "zinc ZINC"]) {
      expect(probeWords(query), query).toBeUndefined();
    }
  });
});

describe("capAbstract", () => {
  it("leaves an abstract that fits, and the article, alone", () => {
    const a = graded({ abstract: "Short text." });
    expect(capAbstract(a, 11)).toBe(a);
    expect(capAbstract(graded(), 0)).toMatchObject({ studyType: "unknown" });
  });

  it("cuts at a word and ends with an ellipsis, within the limit", () => {
    const capped = capAbstract(graded({ abstract: "one two three four" }), 12);
    expect(capped.abstract).toBe("one two…");
    expect(capped.abstract!.length).toBeLessThanOrEqual(12);
    expect(capped.abstractTruncated).toBe(true);
  });

  it("leaves the abstract out at 0, and keeps saying that the article had one", () => {
    const capped = capAbstract(graded({ abstract: "text" }), 0);
    expect(capped).not.toHaveProperty("abstract");
    expect(capped.abstractTruncated).toBe(true);
  });

  it("does not cut a long word through a surrogate pair", () => {
    const capped = capAbstract(graded({ abstract: "😀😀😀😀😀" }), 4);
    expect(capped.abstract).toBe("😀…");
  });
});

describe("dedupeRecords", () => {
  it("merges copies that are linked only through a third one, at the place of the first", () => {
    const byDoi = graded({ id: "PPR1", doi: "10.1234/x", database: "europepmc" });
    const other = graded({ id: "9", doi: "10.1234/y" });
    const byPmid = graded({ id: "5", database: "pubmed" });
    const both = graded({ id: "5", doi: "10.1234/X", database: "europepmc" });
    const merged = dedupeRecords([byDoi, other, byPmid, both]);
    expect(merged.map((a) => a.id)).toEqual(["PPR1", "9"]);
  });

  it("keeps records without a DOI of different databases apart unless their ids are PMIDs", () => {
    const records = [graded({ id: "ru-1", database: "russiarxiv" }), graded({ id: "ru-1", database: "chinaxiv" }), graded({ id: "ru-1", database: "russiarxiv" })];
    expect(dedupeRecords(records)).toHaveLength(2);
    expect(dedupeRecords([graded({ id: "7", database: "pubmed" }), graded({ id: "7", database: "europepmc" })])).toHaveLength(1);
  });
});
