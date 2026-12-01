/**
 * A PubMed query as the adapters read it: its terms, quoted phrases, parentheses and field tags as tokens that join back
 * into it, and the term a tag applies to. Europe PMC's translation of the query (europepmc-query.ts) and the warnings for
 * what it removes (europepmc-query-warnings.ts) read a query the same way.
 */

/** A PubMed field tag: "[tiab]", "[Title/Abstract]", "[mh:noexp]", "[tiab:~3]", "[ tiab ]"; group 1 is its name and modifier. */
export const PUBMED_TAG = String.raw`\[\s*([A-Za-z][A-Za-z /:-]{0,40}?(?::~\d{1,3})?)\s*\]`;

/**
 * The query without PubMed field tags ("cognition[tiab]" → "cognition"), for databases
 * that would search a tag as a word: Europe PMC finds 16 records for
 * `creatine AND cognition[tiab]` and 7,179 for `creatine AND cognition` (2026-10-20).
 * Bracketed text with digits, such as the radiotracer "[18F]FDG", is kept.
 */
export function withoutPubMedTags(query: string): string {
  return query
    .replace(new RegExp(PUBMED_TAG, "g"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** The text as tag names and type names are compared: trimmed, each run of white space one space, in lower case. */
export const comparable = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();

/** The operators of a PubMed query; a word of them is no term. */
export const OPERATOR = /^(?:AND|OR|NOT)$/;

export type QueryToken =
  | { kind: "space" | "open" | "close" | "word"; text: string }
  | { kind: "quoted"; text: string }
  | { kind: "tag"; text: string; name: string };

/** Splits a query into tokens that join back into it. Throws on an unterminated quote or unbalanced parentheses. */
export function tokenize(query: string): QueryToken[] {
  const tokens: QueryToken[] = [];
  const tagAt = (i: number): RegExpExecArray | null => {
    const re = new RegExp(PUBMED_TAG, "y");
    re.lastIndex = i;
    return re.exec(query);
  };
  let depth = 0;
  let i = 0;
  while (i < query.length) {
    const c = query[i]!;
    if (/\s/.test(c)) {
      let end = i + 1;
      while (end < query.length && /\s/.test(query[end]!)) end++;
      tokens.push({ kind: "space", text: query.slice(i, end) });
      i = end;
    } else if (c === "(" || c === ")") {
      depth += c === "(" ? 1 : -1;
      if (depth < 0) throw new Error("unbalanced parentheses");
      tokens.push({ kind: c === "(" ? "open" : "close", text: c });
      i++;
    } else if (c === '"') {
      const end = query.indexOf('"', i + 1);
      if (end < 0) throw new Error("unterminated quote");
      tokens.push({ kind: "quoted", text: query.slice(i, end + 1) });
      i = end + 1;
    } else {
      const tag = c === "[" ? tagAt(i) : null;
      if (tag) {
        tokens.push({ kind: "tag", text: tag[0], name: comparable(tag[1]!) });
        i += tag[0].length;
        continue;
      }
      let end = i + 1;
      while (end < query.length && !/[\s()"]/.test(query[end]!) && !(query[end] === "[" && tagAt(end))) end++;
      tokens.push({ kind: "word", text: query.slice(i, end) });
      i = end;
    }
  }
  if (depth !== 0) throw new Error("unbalanced parentheses");
  return tokens;
}

/** The term a tag applies to: a quoted phrase (its text between the quotes) or the unquoted words before it. */
export type FoundOperand = { kind: "quoted"; start: number; text: string } | { kind: "words"; start: number; words: string[] };
/**
 * What a tag applies to, as PubMed reads it. "ambiguous": PubMed's reading depends on more than the query text, because the
 * tag follows a parenthesised group ("group") or the term is joined to the text around it ("text").
 */
type TagOperand = { kind: "none" } | { kind: "ambiguous"; after: "group" | "text"; close?: number } | FoundOperand;

/**
 * The operand of the tag at `index`. PubMed applies a tag to the term before it: a quoted phrase or one
 * word; several unquoted words before a tag are searched as a phrase only if PubMed's phrase index has
 * it ("sleep apnea[tiab]" is the phrase, "creatine cognition[tiab]" is creatine mapped to MeSH and
 * words anywhere, AND "cognition"[Title/Abstract]; esearch, 2026-11-16). A tag after a parenthesised group
 * is ignored when the group has an operator, and a word glued to a quote or a parenthesis is not a term.
 */
export function operandOf(tokens: QueryToken[], index: number): TagOperand {
  let k = index - 1;
  while (k >= 0 && tokens[k]!.kind === "space") k--;
  const last = tokens[k];
  if (!last || last.kind === "open" || last.kind === "tag") return { kind: "none" };
  if (last.kind === "close") return { kind: "ambiguous", after: "group", close: k };
  const glued = (at: number): boolean => {
    const before = tokens[at - 1];
    return before !== undefined && (before.kind === "word" || before.kind === "quoted" || before.kind === "close" || before.kind === "tag");
  };
  if (last.kind === "quoted") return glued(k) ? { kind: "ambiguous", after: "text" } : { kind: "quoted", start: k, text: last.text.slice(1, -1) };
  const words: string[] = [];
  let start = k;
  while (k >= 0 && tokens[k]!.kind === "word" && !OPERATOR.test(tokens[k]!.text)) {
    words.unshift(tokens[k]!.text);
    start = k;
    if (glued(k)) return { kind: "ambiguous", after: "text" };
    k--;
    while (k >= 0 && tokens[k]!.kind === "space") k--;
  }
  return words.length > 0 ? { kind: "words", start, words } : { kind: "none" };
}

/** The most characters of a group a warning quotes; a longer one is not, and gets no rewrite. */
const MAX_GROUP_TEXT = 200;

/** The parenthesised group that ends at token `close`, as written; undefined when it is long, or has no opening parenthesis. */
export function groupBefore(tokens: QueryToken[], close: number): string | undefined {
  let depth = 0;
  let length = 0;
  for (let k = close; k >= 0; k--) {
    const { kind, text } = tokens[k]!;
    length += text.length;
    if (length > MAX_GROUP_TEXT) return undefined;
    if (kind === "close") depth++;
    else if (kind === "open" && --depth === 0) return tokens.slice(k, close + 1).map((t) => t.text).join("");
  }
  return undefined;
}
