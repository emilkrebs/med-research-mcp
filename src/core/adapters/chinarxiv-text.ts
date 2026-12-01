/** The full text ChinaRxiv returns, as Markdown, without what costs characters and says nothing. */

/** The line the API puts where a page of the source begins: `<!-- source-page: 001 -->`. */
const SOURCE_PAGE_MARK = /^\s*<!-- source-page: \d+ -->\s*$/;
/** A line of a Markdown table: it starts with a pipe, after at most three spaces. */
const TABLE_ROW = /^ {0,3}\|/;
/** A table row without text: only pipes and whitespace between them (`|  |  |`). */
const EMPTY_ROW = /^[\s|]*$/;
/** The row under a table's header: cells of dashes, with or without alignment colons (`|---|:--:|`). */
const DELIMITER_ROW = /^ {0,3}\|(?:\s*:?-+:?\s*(?:\||$))+\s*$/;
/** A fence that opens or closes a code block, three or more backticks or tildes; nothing inside one is touched. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The body ChinaRxiv returns without what costs characters and says nothing: the `<!-- source-page: NNN -->`
 * line the API puts at the start of each source page, and table rows that hold no text. Nothing else changes.
 *
 * A table stays a table: a row with no text goes, except an empty row above a delimiter row, which is a header
 * (the API gives a table that goes on over source pages an empty header on each: chinaxiv-202609.00291 has one on
 * every one of the source pages 25 to 29, and dropping it would leave a delimiter without a header), and a table
 * with no text in any row goes whole. Where a removed line left blank lines side by side, one remains.
 * Code blocks are left as they are.
 *
 * Measured on 2026-11-28 on 22 texts (21 ChinaXiv, 1 RussiaRxiv), as the API returned them and as fetchText returns
 * them: 1,100,938 characters to 1,094,722. 20 of them had `source-page` lines (222 in all, 25 characters
 * each, and blank lines); only chinaxiv-202609.00291 had rows with no text: 6 empty headers, each over body rows with
 * text, which stay.
 */
export function cleanChinarxivText(markdown: string): string {
  const lines = markdown.split("\n");
  const kept: string[] = [];
  // A line was removed since the last line that stayed: the blank lines that follow must not pile up.
  let removed = false;
  const keep = (line: string): void => {
    if (line.trim() === "" && removed && (kept.length === 0 || kept[kept.length - 1]!.trim() === "")) return;
    if (line.trim() !== "") removed = false;
    kept.push(line);
  };

  // The fence that opened the code block we are in. Only a fence of the same character, at least as long and with nothing
  // after it closes it: a `~~~` line inside a ``` block is code.
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = FENCE.exec(line)?.[1];
    if (fence === undefined && marker) {
      fence = marker;
      keep(line);
      continue;
    }
    if (fence !== undefined) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      keep(line);
      continue;
    }
    if (SOURCE_PAGE_MARK.test(line)) {
      removed = true;
      continue;
    }
    if (!TABLE_ROW.test(line)) {
      keep(line);
      continue;
    }
    // A table: the rows from here to the first line that isn't one.
    let end = i;
    while (end + 1 < lines.length && TABLE_ROW.test(lines[end + 1]!)) end += 1;
    const rows = lines.slice(i, end + 1);
    i = end;
    const out = rowsWithText(rows);
    if (out.length !== rows.length) removed = true;
    for (const row of out) keep(row);
  }
  return kept.join("\n").trim();
}

/**
 * The rows of a table that hold text: a row with no text goes, except an empty row above a delimiter row, which is a
 * header; a table with no text in any row goes whole.
 */
function rowsWithText(rows: string[]): string[] {
  const hasText = rows.some((row) => !EMPTY_ROW.test(row) && !DELIMITER_ROW.test(row));
  return hasText ? rows.filter((row, k) => !EMPTY_ROW.test(row) || DELIMITER_ROW.test(rows[k + 1] ?? "")) : [];
}
