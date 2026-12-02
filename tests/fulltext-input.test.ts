import { describe, expect, it } from "vitest";
import { asEuropePmcId, classifyId } from "../src/core/fulltext/article-id";
import { checkInput } from "../src/core/fulltext/input";
import { isCachedSource, isDoiRoute } from "../src/core/fulltext/sources";
import { ResearchApiException } from "../src/core/errors";

describe("classifyId", () => {
  it("takes a PMID as its own record's id, to check a DOI against", () => {
    expect(classifyId("12345678")).toMatchObject({ recordId: "12345678", checkable: true, resolvesAlone: true, europePmcId: undefined, otherId: undefined, chinarxivId: undefined });
  });

  it("reads a PMCID or preprint id in upper case, whatever case it came in", () => {
    expect(classifyId("pmc1182327")).toMatchObject({ europePmcId: "PMC1182327", recordId: "PMC1182327", checkable: true });
    expect(classifyId("ppr123456")).toMatchObject({ europePmcId: "PPR123456", recordId: "PPR123456", otherId: undefined });
  });

  it("reads an id of another Europe PMC source, with its prefix, in upper case", () => {
    expect(classifyId("cba:644335")).toMatchObject({ otherId: "CBA:644335", recordId: "CBA:644335", europePmcId: undefined });
    expect(classifyId("IND609546324")).toMatchObject({ otherId: "IND609546324" });
    expect(classifyId("NBK625970")).toMatchObject({ otherId: "NBK625970" });
  });

  it("reads a ChinaRxiv id in lower case, with its corpus, and has no record to check a DOI against", () => {
    expect(classifyId("chinaxiv-202401.00001")).toMatchObject({ chinarxivId: "chinaxiv-202401.00001", chinarxivCorpus: "chinaxiv", checkable: false, resolvesAlone: true });
    expect(classifyId("RU-202401.00001")).toMatchObject({ chinarxivId: "ru-202401.00001", chinarxivCorpus: "russiarxiv", otherId: undefined });
  });

  it("finds no record for an id of none of those shapes, which needs a DOI", () => {
    for (const id of ["xyz-1", "10.1000/xyz", ""]) {
      expect(classifyId(id), id).toMatchObject({ recordId: undefined, checkable: false, resolvesAlone: false });
    }
  });

  it("reads Europe PMC's ids as asEuropePmcId does", () => {
    expect(asEuropePmcId("pmc1")).toBe("PMC1");
    expect(asEuropePmcId("PPR9")).toBe("PPR9");
    expect(asEuropePmcId("CBA:1")).toBeUndefined();
    expect(asEuropePmcId("123")).toBeUndefined();
  });
});

describe("checkInput", () => {
  it("names a doi that is not one, and asks for a DOI where there is none", () => {
    expect(() => checkInput({ id: "xyz-1", doi: "https://example.org/a" }, undefined)).toThrow(ResearchApiException);
    expect(() => checkInput({ id: "xyz-1", doi: "https://example.org/a" }, undefined)).toThrow(/https:\/\/example\.org\/a/);
    expect(() => checkInput({ id: "xyz-1" }, undefined)).toThrow(/doi/i);
  });

  it("reads a PMID written with a prefix or leading zeros as its digits", () => {
    expect(checkInput({ id: " MED:00012345 " }, undefined).ids.id).toBe("12345");
  });

  it("refuses an offset or maxChars that is not a whole number of characters", () => {
    expect(() => checkInput({ id: "1", offset: -1 }, undefined)).toThrow(/offset/);
    expect(() => checkInput({ id: "1", offset: 1.5 }, undefined)).toThrow(/offset/);
    expect(() => checkInput({ id: "1", maxChars: 0 }, undefined)).toThrow(/maxChars/);
  });

  it("caps maxChars at the limit, and reads the DOI given as a bare DOI", () => {
    expect(checkInput({ id: "1", maxChars: 5000 }, 1000)).toMatchObject({ maxChars: 1000, offset: 0 });
    expect(checkInput({ id: "xyz-1", doi: "https://doi.org/10.1000/xyz." }, undefined)).toMatchObject({ inputDoi: "10.1000/xyz", givenDoi: "https://doi.org/10.1000/xyz." });
  });
});

describe("sources", () => {
  it("caches only the texts of open-access sources", () => {
    expect(["europepmc", "unpaywall", "proxy", "direct", "chinarxiv"].filter(isCachedSource)).toEqual(["europepmc", "unpaywall"]);
  });

  it("calls a source a DOI route when its text is fetched by the DOI", () => {
    expect((["europepmc", "unpaywall", "proxy", "direct", "chinarxiv", undefined] as const).filter(isDoiRoute)).toEqual(["unpaywall", "proxy", "direct"]);
  });
});
