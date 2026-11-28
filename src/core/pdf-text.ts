/**
 * Layout noise in the text pdf.js extracts from a PDF, taken out before the text is cached or kept for
 * paging, so that `totalChars` and `offset` count the text a caller reads. pdf-parse ends the text of each
 * page with a line `-- N of M --` and joins the items of a visual line with tabs. Three kinds of line are
 * layout, not article:
 *
 *   - page markers (`-- 42 of 42 --`);
 *   - manuscript line numbers: the left-margin numbering of a preprint. They come out as a line of the
 *     number alone (for an empty manuscript line) or as a tab and the number at the end of the line it
 *     belongs to ("…allosteric<TAB>1");
 *   - running headers and footers: a journal's name, a licence statement, "Page 3".
 *
 * The cleanup must never touch article content, and a table's cells come out of a PDF as lines of bare
 * numbers and as numbers at the end of a row, a chart's axis as a column of bare numbers, so every rule needs
 * more than a line's shape:
 *
 *   - a line number counts only inside a run of at least {@link MIN_RUN} numbers on one page, each one
 *     more than the one before, and only when such runs are on at least {@link MIN_NUMBERED_PAGES} pages. A
 *     margin number sits beside the text of its line, so at least half of the numbers of a run must be the kind
 *     at the end of a line, behind text that has a letter in it; the first and the last of the run must be. A
 *     number alone is part of such a run only between two of those (the number of an empty manuscript line). A
 *     column of bare numbers (the ticks of a chart's axis, years, a table's row numbers, a reference list's labels)
 *     is no run, and neither are the page numbers (one a page). Nor is a column that numbers its own rows: where
 *     a quarter of the lines of a run have their number in their text ("Week 3 dose in mg", 3), it is a table's;
 *   - a header or footer is a line that appears once on each of at least half the pages of a PDF of
 *     {@link MIN_PAGES} or more, and at least {@link MIN_OCCURRENCES} times, every time among the first or last
 *     {@link EDGE_LINES} lines of its page and with at least {@link MIN_LETTERS} letters in it. Its digits are
 *     not compared ("Page 3" matches "Page 4"), but they must be the same every time, but for one number that
 *     is the page's own every time, and then the line must not be only a label for something that happens to
 *     stand on that page: a "Table 2" on page 2 and a "Figure 3" on page 3 are the pages' tables and figures,
 *     not running lines (see {@link namesPage}, {@link numberedByPage}). Its first occurrence stays, so that a
 *     licence statement, a journal's name or a "RETRACTED" stamp is still said once, and so does a table header
 *     that is repeated on every page its table continues on.
 *
 * Where a text has no markers (`pdfToText` is injectable, and a future pdf-parse may format differently) it is
 * one page, and nothing is looked for in one page: it comes back as it was.
 *
 * Measured on 2026-11-28 on four PDFs, as pdf-parse returned them and as a call returns them: PPR1350524
 * (bioRxiv, 42 pages, line numbers) 93,678 characters to 76,358, 10.3389/fneur.2024.1391448 (Frontiers, 37
 * pages) 142,926 to 138,332, PPR1332479 (medRxiv, 31 pages, line numbers and tables) 68,912 to 55,616, PPR1336021
 * (medRxiv, 17 pages, tables) 38,241 to 33,814. Of the lines with two or more numbers in them, the only ones
 * gone were repeat copies of a header or footer, and a margin number off the end of a line; four pages with a
 * "Table k" on page k and a 0 to 10 axis on three figure pages lose no line. Left, because no rule reaches
 * them: 183 of PPR1350524's 838 margin numbers (110 on its reference list, where the numbering skips), the header
 * of 6 of the Frontiers PDF's 37 pages, which is split over several lines, and the footer of the last 4 of
 * PPR1336021's 17 pages, which differs from the others'. Not told apart from margin numbers: a table whose last
 * column counts 1, 2, 3 behind a label, over three pages of ten rows.
 */

/** A line pdf-parse puts after the text of each page: "-- 42 of 42 --". */
const PAGE_MARKER = /^-- \d+ of \d+ --\s*$/;
/** What a margin number looks like: up to four digits, as a line of its own or after the tab at the end of a line. */
const LINE_NUMBER = /^\d{1,4}$/;
/** The fewest numbers in a run of line numbers, each one more than the one before, on one page. */
const MIN_RUN = 10;
/** The fewest pages with such a run for a PDF to count as numbered. */
const MIN_NUMBERED_PAGES = 3;
/** The fewest pages of a PDF whose running headers and footers are looked for. */
const MIN_PAGES = 3;
/** The fewest times a line must appear to be a running header or footer, which half the pages of a short PDF isn't. */
const MIN_OCCURRENCES = 3;
/** How many lines at the top and at the bottom of a page a running header or footer is among. */
const EDGE_LINES = 5;
/** The fewest letters in a running header or footer: "- 3 -", "p. 3" and the "Yes" or "SD" of a table's cells are left. */
const MIN_LETTERS = 4;

/** A line of a page; `cut` says that something was taken out of its place, so blank lines beside it merge. */
interface Line {
  text: string;
  cut: boolean;
}

const isBlank = (line: Line): boolean => line.text.trim() === "";

/** What a line gives as a manuscript line number if its shape allows it, `bare` when the number is the whole line, and the rest of the line. */
function numberOf(text: string): { value: number; bare: boolean; rest: string } | undefined {
  if (LINE_NUMBER.test(text.trim())) return { value: Number(text.trim()), bare: true, rest: "" };
  const tab = text.lastIndexOf("\t");
  if (tab <= 0) return undefined;
  const tail = text.slice(tab + 1).trim();
  const rest = text.slice(0, tab).trimEnd();
  return LINE_NUMBER.test(tail) && /\p{L}/u.test(rest) ? { value: Number(tail), bare: false, rest } : undefined;
}

/** Whether the text of a line has the number in it as a number of its own ("Week 3 dose in mg" for 3). */
function hasNumber(text: string, value: number): boolean {
  return (text.match(/(?<![\p{L}\d.])\d+(?![\p{L}\d])/gu) ?? []).some((n) => Number(n) === value);
}

/**
 * The runs of line numbers on one page that are long enough and have the text beside them that margin numbers do
 * (see the header of this file), as the indexes of their lines.
 */
function numberRuns(page: Line[]): number[][] {
  const runs: number[][] = [];
  let run: { index: number; bare: boolean; own: boolean }[] = [];
  let last = -1;
  const close = (): void => {
    // A number alone at either end has nothing of the margin beside it: it stays.
    while (run.length > 0 && run[0]!.bare) run.shift();
    while (run.length > 0 && run[run.length - 1]!.bare) run.pop();
    const behindText = run.filter((m) => !m.bare).length;
    // A margin number is no part of its line. Where the line has the number in it, the row is numbered by its own
    // content (a titration table's "Week 3 dose in mg", then 3), and a run of those is a column of the table.
    const own = run.filter((m) => m.own).length;
    if (run.length >= MIN_RUN && behindText * 2 >= run.length && own * 4 < behindText) runs.push(run.map((m) => m.index));
    run = [];
  };
  page.forEach((line, index) => {
    const found = numberOf(line.text);
    if (!found) return;
    const member = { index, bare: found.bare, own: !found.bare && hasNumber(found.rest, found.value) };
    if (run.length > 0 && found.value === last + 1) run.push(member);
    else {
      close();
      run = [member];
    }
    last = found.value;
  });
  close();
  return runs;
}

/** Takes the manuscript line numbers out of the pages, when enough pages have them. */
function removeLineNumbers(pages: Line[][]): void {
  const runs = pages.map(numberRuns);
  if (runs.filter((r) => r.length > 0).length < MIN_NUMBERED_PAGES) return;
  pages.forEach((page, p) => {
    for (const index of runs[p]!.flat()) {
      const line = page[index]!;
      // An empty manuscript line is a gap between paragraphs: it stays as a blank line.
      line.text = numberOf(line.text)!.rest;
      if (line.text === "") line.cut = true;
    }
  });
}

/** A line that might be a running header or footer: where it stands on its page, and the text it has there. */
interface Occurrence {
  page: number;
  index: number;
  text: string;
  atEdge: boolean;
}

/** The words that say "this is the page" in a running line, as the languages of the journals write them. */
const PAGE_WORDS: ReadonlySet<string> = new Set(["page", "pages", "pg", "pp", "seite", "pagina", "página", "pág", "sida", "strona", "страница"]);
/** The words that label a table, figure or section; a line of nothing else names the thing on its page, not the page. */
const LABEL_WORDS: ReadonlySet<string> = new Set([
  "table", "tab", "figure", "fig", "supplementary", "supplemental", "supporting", "supplement", "extended", "data", "box", "appendix",
  "annex", "section", "panel", "scheme", "chart", "plate", "equation", "exhibit", "video", "movie", "text", "note", "item",
]);

/**
 * Whether a line whose digits are the page's own number may be a running line. The page's number is what a "Page 2"
 * or a "Frontiers in Neurology 02" carries, but a "Table 2" on page 2 carries the table's: the lines of a PDF with a
 * table or a figure on each page are the same shape, so what the words say decides. A line with one word has to be
 * the word for page; one with more than one is not a running line if each of its words labels a table, figure or
 * section ("Supplementary Table S2"). A "Patient 2" or "Step 3" on a page of its own is a single word, and stays.
 */
function namesPage(text: string): boolean {
  const words = text.toLowerCase().match(/\p{L}{2,}/gu) ?? [];
  if (words.length === 1) return PAGE_WORDS.has(words[0]!);
  return words.length > 0 && !words.every((w) => LABEL_WORDS.has(w));
}

/**
 * Whether the lines of a group, which differ in digits only, differ in exactly one number and that is the page's own,
 * a number of its own (not part of "Value2" or "S2") on every page: every other number is the same every time.
 * "Figure 2, caption number 2" has two that rise with the page, and is no page header.
 */
function numberedByPage(group: Occurrence[]): boolean {
  const numbers = group.map((o) => [...o.text.matchAll(/\d+/g)]);
  let ofPage = 0;
  for (let j = 0; j < numbers[0]!.length; j++) {
    if (numbers.every((n) => n[j]![0] === numbers[0]![j]![0])) continue;
    const alone = (o: Occurrence, m: RegExpMatchArray): boolean =>
      !/[\p{L}\d]/u.test(o.text[m.index! - 1] ?? "") && !/[\p{L}\d]/u.test(o.text[m.index! + m[0].length] ?? "");
    if (!group.every((o, k) => Number(numbers[k]![j]![0]) === o.page + 1 && alone(o, numbers[k]![j]!))) return false;
    ofPage += 1;
  }
  return ofPage === 1;
}

/**
 * Takes the running headers and footers out of the pages, all but the first of each. Lines count as the same when
 * only their digits differ ("Page 3", "Page 4"), but a group of such lines is a running line only when it is
 * once a page, on at least half the pages and at least {@link MIN_OCCURRENCES}, always at the edge of the page,
 * and either identical in every digit (a licence statement, a date and DOI) or numbered with the page's own number
 * every time ("Frontiers in Neurology 02") by a line that names the page ({@link namesPage}): the "Figure 11" and
 * "Figure 12" that head the pages of an appendix, and the rows of a table that continues over pages, differ in
 * digits in no such way, and stay.
 */
function removeRunningLines(pages: Line[][]): void {
  if (pages.length < MIN_PAGES) return;
  const groups = new Map<string, Occurrence[]>();
  pages.forEach((page, p) => {
    const filled = page.flatMap((line, index) => (isBlank(line) ? [] : [index]));
    filled.forEach((index, position) => {
      const text = page[index]!.text.replace(/\s+/g, " ").trim();
      if ((text.match(/\p{L}/gu)?.length ?? 0) < MIN_LETTERS) return;
      const key = text.replace(/\d+/g, "#");
      const atEdge = position < EDGE_LINES || position >= filled.length - EDGE_LINES;
      const group = groups.get(key) ?? [];
      group.push({ page: p, index, text, atEdge });
      groups.set(key, group);
    });
  });
  for (const group of groups.values()) {
    if (!group.every((o) => o.atEdge) || new Set(group.map((o) => o.page)).size !== group.length) continue;
    if (group.length < MIN_OCCURRENCES || group.length * 2 < pages.length) continue;
    const identical = group.every((o) => o.text === group[0]!.text);
    if (!identical && !(namesPage(group[0]!.text) && numberedByPage(group))) continue;
    for (const o of group.slice(1)) pages[o.page]![o.index] = { text: "", cut: true };
  }
}

/**
 * A page's lines as text: blank lines beside a cut become one, and the page starts and ends with a line that has text.
 * Only blank lines are dropped at either end, never the spaces or tabs of the first or last line (a table's empty first cell).
 */
function pageText(page: Line[]): string {
  const out: string[] = [];
  for (let i = 0; i < page.length; ) {
    if (!isBlank(page[i]!)) {
      out.push(page[i]!.text);
      i += 1;
      continue;
    }
    let end = i;
    while (end < page.length && isBlank(page[end]!)) end += 1;
    const cut = page.slice(i, end).some((line) => line.cut);
    if (cut) out.push("");
    else out.push(...page.slice(i, end).map((line) => line.text));
    i = end;
  }
  while (out.length > 0 && out[0]!.trim() === "") out.shift();
  while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
  return out.join("\n");
}

/**
 * The text of a PDF without page markers, manuscript line numbers, and running headers and footers (see the
 * header of this file for what each is, and for what is left alone). The pages that remain are separated by
 * a blank line.
 */
export function cleanPdfText(text: string): string {
  const pages: Line[][] = [[]];
  for (const raw of text.split("\n")) {
    if (PAGE_MARKER.test(raw)) pages.push([]);
    else pages[pages.length - 1]!.push({ text: raw, cut: false });
  }
  // The text ends with the last page's marker: nothing follows it.
  if (pages.length > 1 && pages[pages.length - 1]!.every(isBlank)) pages.pop();

  removeLineNumbers(pages);
  removeRunningLines(pages);
  return pages
    .map(pageText)
    .filter((page) => page !== "")
    .join("\n\n");
}
