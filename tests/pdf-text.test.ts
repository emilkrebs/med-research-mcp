import { describe, expect, it } from "vitest";
import { cleanPdfText } from "../src/core/pdf-text";

/** Text as pdf-parse returns it: each page's text, then "-- N of M --" between blank lines. */
function pdf(pages: string[][]): string {
  return pages.map((lines, i) => `${lines.join("\n")}\n\n-- ${i + 1} of ${pages.length} --\n\n`).join("").trim();
}

/** The same pages as cleanPdfText should leave them when it changes nothing: no markers, a blank line between the pages. */
const unmarked = (text: string): string => text.replace(/\n\n-- \d+ of \d+ --(\n\n|$)/g, (_, end: string) => (end ? "\n\n" : ""));

/** A page of `count` lines of prose that differ from every other line of the document. */
const prose = (page: number, count: number): string[] => Array.from({ length: count }, (_, i) => `Sentence ${page}-${i} of the article body, which is its own.`);

describe("page markers", () => {
  it("takes them out and separates the pages with a blank line", () => {
    const text = pdf([["First page.", "Second line."], ["Next page."], ["Last page."]]);
    expect(cleanPdfText(text)).toBe("First page.\nSecond line.\n\nNext page.\n\nLast page.");
  });

  it("leaves a text without markers as it was, and a page that is only noise out", () => {
    const text = "One page of text.\n\nWith a paragraph break.\n\n\nAnd a gap of two.";
    expect(cleanPdfText(text)).toBe(text);
    expect(cleanPdfText(`${text}\n\n-- 1 of 1 --`)).toBe(text);
    expect(cleanPdfText("-- 1 of 2 --\n\nBody.\n\n-- 2 of 2 --")).toBe("Body.");
  });

  it("only takes out a line that is a marker and nothing else", () => {
    const text = "See -- 3 of 5 -- in the table.\n-- 3 of 5 -- values\nThe range -- 3 of 5 --";
    expect(cleanPdfText(text)).toBe(text);
  });
});

describe("running headers and footers", () => {
  const withHeader = (pages: number, header: (n: number) => string, footer?: (n: number) => string): string =>
    pdf(Array.from({ length: pages }, (_, i) => [header(i + 1), ...prose(i + 1, 12), ...(footer ? [footer(i + 1)] : [])]));

  it("keeps the first of a line that repeats on every page, digits aside, and takes out the others", () => {
    const out = cleanPdfText(withHeader(5, (n) => `Journal of Tests \tPage ${n} of 5`, () => "Licensed under CC BY 4.0, a licence that says so"));
    expect(out.split("\n").filter((l) => l.startsWith("Journal of Tests"))).toEqual(["Journal of Tests \tPage 1 of 5"]);
    expect(out.split("\n").filter((l) => l.startsWith("Licensed under"))).toHaveLength(1);
    // The body is whole.
    for (let page = 1; page <= 5; page++) for (let i = 0; i < 12; i++) expect(out).toContain(`Sentence ${page}-${i} of the article body`);
  });

  it("takes out a header whose number is the page's own, written with a leading zero, and leaves one numbered otherwise", () => {
    const own = cleanPdfText(withHeader(12, (n) => `Frontiers in Neurology \t${String(n).padStart(2, "0")} \tfrontiersin.org`));
    expect(own.match(/Frontiers in Neurology/g)).toHaveLength(1);
    // Page numbers that start elsewhere (a journal's own pagination) can't be told from the figure labels below: left.
    const elsewhere = cleanPdfText(withHeader(5, (n) => `Journal of Tests 2024 \t${456 + n}`));
    expect(elsewhere.match(/Journal of Tests 2024/g)).toHaveLength(5);
  });

  it("leaves the labels that head the pages of an appendix, and lines that are not once a page", () => {
    const labels = cleanPdfText(withHeader(5, (n) => `Figure ${n + 10}`, () => "Caption of the figure on its page, which says so"));
    expect(labels.match(/^Figure \d+$/gm)).toHaveLength(5);
    expect(labels.match(/Caption of the figure/g)).toHaveLength(1);
    const twice = cleanPdfText(pdf(Array.from({ length: 4 }, () => ["Placebo group", "Active group", "Placebo group"])));
    expect(twice.match(/Placebo group/g)).toHaveLength(8);
  });

  it("takes out a line that is on at least half the pages and on at least three, not on fewer", () => {
    const withLineOn = (pages: number, on: number[], line: string): string =>
      cleanPdfText(pdf(Array.from({ length: pages }, (_, i) => [...(on.includes(i) ? [line] : []), ...prose(i, 12)])));
    // Three of five, three of six, all three of three: a running header.
    expect(withLineOn(5, [0, 2, 4], "Seen on three pages").match(/Seen on three pages/g)).toHaveLength(1);
    expect(withLineOn(6, [1, 2, 3], "Seen on three pages").match(/Seen on three pages/g)).toHaveLength(1);
    expect(withLineOn(3, [0, 1, 2], "Seen on three pages").match(/Seen on three pages/g)).toHaveLength(1);
    // Two of three and two of four are half or more of the pages, and fewer than three: the second copy of a "Table 2
    // (continued)" or of a heading such as "Results" is the article's.
    expect(withLineOn(3, [1, 2], "Results").match(/Results/g)).toHaveLength(2);
    expect(withLineOn(4, [2, 3], "Table 2 (continued)").match(/Table 2 \(continued\)/g)).toHaveLength(2);
    // Three of seven is fewer than half.
    expect(withLineOn(7, [0, 1, 2], "Seen on three pages").match(/Seen on three pages/g)).toHaveLength(3);
  });

  it("does not look for them in a PDF of fewer than three pages", () => {
    const out = cleanPdfText(withHeader(2, () => "Journal of Tests running header"));
    expect(out.match(/Journal of Tests running header/g)).toHaveLength(2);
  });

  it("leaves a line that also appears in the middle of a page, as a table's cells do", () => {
    const pages = Array.from({ length: 4 }, (_, p) => [...prose(p, 8), "Placebo group", ...prose(p + 10, 8), "Placebo group"]);
    expect(cleanPdfText(pdf(pages)).match(/Placebo group/g)).toHaveLength(8);
  });

  it("leaves lines with fewer than four letters: a page number's own line, a table's \"Yes\" and \"SD\"", () => {
    const out = cleanPdfText(withHeader(5, (n) => `- ${n} -`, () => "SD"));
    expect(out.match(/^- \d -$/gm)).toHaveLength(5);
    expect(out.match(/^SD$/gm)).toHaveLength(5);
  });

  it("keeps the first of a table header that is repeated on every page the table continues on", () => {
    const header = "Study\tN\tMean (SD)\tEffect size";
    const pages = Array.from({ length: 4 }, (_, p) => [header, ...Array.from({ length: 6 }, (_, i) => `Trial ${p}${i}\t${40 + i}\t${(p + i / 10).toFixed(1)} (0.${i})\t0.${p}${i}`)]);
    const out = cleanPdfText(pdf(pages));
    expect(out.match(/Study\tN\tMean \(SD\)\tEffect size/g)).toHaveLength(1);
    for (let p = 0; p < 4; p++) for (let i = 0; i < 6; i++) expect(out).toContain(`Trial ${p}${i}\t${40 + i}\t`);
  });

  it("leaves a stamp such as RETRACTED once, so that the text still says it", () => {
    const pages = Array.from({ length: 6 }, (_, p) => [...prose(p, 12), "RETRACTED", "RETRACTED ON 24 AUGUST 2026"]);
    const out = cleanPdfText(pdf(pages));
    expect(out.match(/^RETRACTED$/gm)).toHaveLength(1);
    expect(out.match(/^RETRACTED ON 24 AUGUST 2026$/gm)).toHaveLength(1);
  });
});

describe("manuscript line numbers", () => {
  /** `pages` pages of `perPage` lines, each with its number after a tab, numbered on through the document; a bare number for an empty line. */
  function numbered(pages: number, perPage = 14, firstBlankAt = 5): { text: string; plain: string } {
    let n = 0;
    const out: string[][] = [];
    const plain: string[][] = [];
    for (let p = 0; p < pages; p++) {
      const page: string[] = [];
      const bare: string[] = [];
      for (let i = 0; i < perPage; i++) {
        n += 1;
        if (i === firstBlankAt) {
          page.push(String(n));
          bare.push("");
        } else {
          page.push(`Body of ${"abcdefghij"[i % 10]}${p} says its own thing\t${n}`);
          bare.push(`Body of ${"abcdefghij"[i % 10]}${p} says its own thing`);
        }
      }
      out.push([String(p + 1), ...page]);
      plain.push([String(p + 1), ...bare]);
    }
    return { text: pdf(out), plain: plain.map((lines) => lines.join("\n")).join("\n\n") };
  }

  it("takes the numbers off the lines, and turns a line that is only a number into a blank line", () => {
    const { text, plain } = numbered(4);
    // Each page's own number (the first line of each page) stays: it is one a page, not a run.
    expect(cleanPdfText(text)).toBe(plain);
    expect(plain).toContain("Body of e0 says its own thing\n\nBody of g0 says its own thing");
  });

  it("leaves the numbers of a PDF that has runs on fewer than three pages", () => {
    const { text } = numbered(2);
    expect(cleanPdfText(text)).toBe(unmarked(text));
  });

  it("leaves a number that is not part of a run of ten", () => {
    // Page 1: a run of 9 (each one more than the one before) only.
    const pages = Array.from({ length: 4 }, (_, p) => Array.from({ length: 9 }, (_, i) => `Row label ${p}-${i}\t${i + 1}`));
    const text = pdf(pages);
    expect(cleanPdfText(text)).toBe(unmarked(text));
  });

  it("leaves a number that is not one more than the one before, as in the ticks of an axis or a column of values", () => {
    const { text } = numbered(4);
    const withAxis = pdf([
      ["Figure 1", "0", "25", "50", "75", "100", "125", "150", "175", "200", "225", "250", "Count of cases"],
      ...text.split(/\n\n-- \d+ of 4 --\n\n/).map((p) => p.split("\n")),
    ]);
    const out = cleanPdfText(withAxis);
    for (const tick of ["0", "25", "50", "75", "100", "125", "150", "175", "200", "225", "250"]) expect(out.split("\n")).toContain(tick);
  });

  it("leaves a number alone on its line among other lines of numbers: a table's cells", () => {
    const { text } = numbered(4);
    const cells = ["Characteristic", "63", "Age", "57", "Male", "40", "Female", "23", "Smoker", "13"];
    const pages = text.split(/\n\n-- \d+ of 4 --\n\n/).map((p) => p.split("\n"));
    pages[1]!.push(...cells);
    const out = cleanPdfText(pdf(pages));
    expect(out).toContain(["Characteristic", "63", "Age", "57", "Male", "40", "Female", "23", "Smoker", "13"].join("\n"));
  });

  it("takes a trailing number only off a line that has a letter before it, so a table row's numbers stay", () => {
    const rows = (p: number) => Array.from({ length: 12 }, (_, i) => `${p}.${i}\t${12 * p + i + 1}`);
    const pages = [rows(0), rows(1), rows(2), rows(3)];
    const text = pdf(pages);
    // Twelve rows a page, the last number of each one more than the one before, on every page: no letters, so numbers.
    expect(cleanPdfText(text)).toBe(unmarked(text));
  });

  it("leaves a number after spaces and not a tab", () => {
    const pages = Array.from({ length: 4 }, (_, p) => Array.from({ length: 12 }, (_, i) => `Sentence ${p}-${i} ends in ${12 * p + i + 1}`));
    const text = pdf(pages);
    expect(cleanPdfText(text)).toBe(unmarked(text));
  });

  it("leaves the numbers of a table inside a numbered document where the table's lines have none", () => {
    const { text } = numbered(4);
    const pages = text.split(/\n\n-- \d+ of 4 --\n\n/).map((p) => p.split("\n"));
    const table = ["Table 1. Baseline", "Variables Cohort IS HS p value", "N 63 38 25", "Age 57.9 (13.2) 59.3 (12.7) 55.9 (13.9) 0.330", "Gender (Male) 40 (63.5) 19 (50.0) 21 (84.0) 0.006"];
    pages[2]!.splice(6, 0, ...table);
    const out = cleanPdfText(pdf(pages));
    expect(out).toContain(table.join("\n"));
  });
});

describe("all three together, and twice", () => {
  it("cleans a text once: a second pass changes nothing", () => {
    const pages = Array.from({ length: 5 }, (_, p) => ["Journal of Tests\tPage " + (p + 1), ...Array.from({ length: 12 }, (_, i) => `Body ${p}-${i} text\t${12 * p + i + 1}`)]);
    const once = cleanPdfText(pdf(pages));
    expect(once).not.toContain("-- 1 of 5 --");
    expect(cleanPdfText(once)).toBe(once);
  });
});

describe("what a PDF has that looks like noise and is not", () => {
  /** The lines of `input` that `cleanPdfText` leaves out, markers aside. */
  function lost(input: string): string[] {
    const left = new Map<string, number>();
    for (const line of cleanPdfText(input).split("\n")) left.set(line.trim(), (left.get(line.trim()) ?? 0) + 1);
    const gone: string[] = [];
    for (const line of input.split("\n").map((l) => l.trim())) {
      if (line === "" || /^-- \d+ of \d+ --$/.test(line)) continue;
      if ((left.get(line) ?? 0) > 0) left.set(line, left.get(line)! - 1);
      else gone.push(line);
    }
    return gone;
  }

  it("leaves the label of a table or figure that stands on the page of its number: Table 2 on page 2", () => {
    // As pdf.js returned a four-page PDF with one table on each page (pdflatex, 2026-11-28).
    const tables =
      "Table 1\nBaseline characteristics by arm\nAge (years) 57.9 59.3\nMale, n (%) 40 (63.5) 19 (50.0)\n\n-- 1 of 4 --\n\n" +
      "Table 2\nPrimary outcome at week 12\nPain score 3.1 6.2\nResponders, n (%) 31 (48.4) 12 (19.7)\n\n-- 2 of 4 --\n\n" +
      "Table 3\nAdverse events\nNausea 5 2\nHeadache 9 8\n\n-- 3 of 4 --\n\n" +
      "Table 4\nSubgroup analysis\nAge < 65 3.0 5.9\nAge ≥ 65 3.4 6.6\n\n-- 4 of 4 --";
    expect(lost(tables)).toEqual([]);
    for (const label of ["Figure", "Fig.", "Panel", "Box", "Patient", "Supplementary Table S", "Appendix", "Table S"]) {
      const text = pdf([1, 2, 3, 4].map((k) => [`${label}${label.endsWith("S") ? "" : " "}${k}`, ...prose(k, 8)]));
      expect(lost(text), label).toEqual([]);
    }
  });

  it("takes out a Page k that stands on page k, and a header that has more than a label's words", () => {
    const pages = [1, 2, 3, 4].map((k) => [`Page ${k}`, ...prose(k, 8)]);
    expect(lost(pdf(pages))).toEqual(["Page 2", "Page 3", "Page 4"]);
    const journal = [1, 2, 3, 4].map((k) => [`Table of contents ${k} | Journal of Tests`, ...prose(k, 8)]);
    expect(lost(pdf(journal))).toHaveLength(3);
  });

  it("leaves lines that differ in more than the page's number, or in a number inside a word", () => {
    expect(lost(pdf([1, 2, 3, 4].map((k) => [`Caption of figure ${k}, unique text number ${k}`, ...prose(k, 8)])))).toEqual([]);
    expect(lost(pdf([1, 2, 3, 4].map((k) => [`Characteristic\tValue${k}`, ...prose(k, 8)])))).toEqual([]);
    // A number that is not the page's own: a dose that rises by one from a page to the next.
    expect(lost(pdf([1, 2, 3, 4].map((k) => [`Dose ${k + 1} mg of the study drug`, ...prose(k, 8)])))).toEqual([]);
  });

  it("leaves the ticks of an axis, years, a table's row numbers and a reference list's labels", () => {
    // As pdf.js returned a four-page PDF with a 0 to 10 axis on each of three figure pages (pdflatex + TikZ, 2026-11-28).
    const axis =
      "Methods\nPain was scored on a visual analogue scale from 0 to 10 at each visit. We enrolled adults with\nchronic low back pain and followed them for twelve weeks. The primary outcome was the change\nin the pain score from baseline to week twelve.\n1\n\n-- 1 of 4 --\n\n" +
      "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\nFigure 1. Mean pain score (0 to 10) at baseline.\nPain fell from 7 at baseline to 3 at week twelve in the treated group, a difference of 4 points.\n2\n\n-- 2 of 4 --\n\n" +
      "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\nFigure 2. Mean pain score (0 to 10) at week six.\nIn the placebo group the score fell from 7 to 6, a difference of 1 point.\n3\n\n-- 3 of 4 --\n\n" +
      "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\nFigure 3. Mean pain score (0 to 10) at week twelve.\nThe effect persisted at twelve weeks.\n4\n\n-- 4 of 4 --";
    expect(lost(axis)).toEqual([]);
    const ticks = (n: number, from = 1) => Array.from({ length: n }, (_, i) => String(from + i));
    expect(lost(pdf([1, 2, 3].map((k) => [...prose(k, 6), "Kaplan-Meier survival", ...ticks(12), "Months since randomisation", ...prose(k + 10, 6)])))).toEqual([]);
    expect(lost(pdf([1, 2, 3].map((k) => [...prose(k, 6), ...ticks(10, 2010), "Year", ...prose(k + 10, 6)])))).toEqual([]);
    const cells = (k: number) => ["No.", "Gene", "log2FC", ...Array.from({ length: 12 }, (_, i) => [String(i + 1), `GENE${k}${i}`, (0.5 + i / 10).toFixed(2)]).flat()];
    expect(lost(pdf([1, 2, 3].map((k) => [...prose(k, 4), ...cells(k), ...prose(k + 10, 4)])))).toEqual([]);
    const refs = (start: number) => Array.from({ length: 12 }, (_, i) => [String(start + i), `Author ${start + i} et al. Journal 20${10 + i};${start + i}:100-110.`]).flat();
    expect(lost(pdf([refs(1), refs(13), refs(25)]))).toEqual([]);
  });

  it("leaves a column that numbers its own rows, behind text", () => {
    const weeks = (k: number) => [...prose(k, 4), ...Array.from({ length: 12 }, (_, i) => `Week ${i + 1} dose in mg\t${i + 1}`), ...prose(k + 10, 4)];
    expect(lost(pdf([1, 2, 3].map(weeks)))).toEqual([]);
  });

  it("leaves the numbers alone at either end of a run, which have no text beside them", () => {
    // Twelve numbered lines on each of three pages, with bare numbers (ticks) rising on from the last one.
    let n = 0;
    const page = (k: number) => [
      ...Array.from({ length: 12 }, () => `Line of body text ${"abcdefghijkl"[n % 12]}${k}\t${++n}`),
      String(++n),
      String(++n),
    ];
    const text = pdf([1, 2, 3].map(page));
    // The numbers behind text are taken off, the bare numbers after them are not.
    expect(cleanPdfText(text)).not.toMatch(/\t\d/);
    expect(lost(text).filter((l) => /^\d+$/.test(l))).toEqual([]);
    expect(cleanPdfText(text).split("\n").filter((l) => /^\d+$/.test(l))).toHaveLength(6);
  });

  it("keeps the spaces and tabs that start a page: an empty first table cell", () => {
    const text = "\t" + pdf([["Cohort\tIS\tHS", "N\t63\t38\t25", ...prose(1, 3)], [" \t 12.5\t13.1", ...prose(2, 3)], prose(3, 3)]);
    const out = cleanPdfText(text);
    expect(out.startsWith("\tCohort\tIS\tHS")).toBe(true);
    expect(out).toContain("\n\n \t 12.5\t13.1\n");
  });
});
