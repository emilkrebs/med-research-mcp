/**
 * Europe PMC's reading of a PubMed query: the field tags of PubMed translated into the Europe PMC fields that hold the
 * same thing, or removed, and a warning for each one removed. The tokenizer that reads a query's terms, quotes and tags
 * is here too, as the warnings' rewrites and the check for unquoted hyphenated names read a query the same way.
 */

import { joinList, quote } from "../prose.js";
import { isoDateBound } from "./dates.js";

/** A PubMed field tag: "[tiab]", "[Title/Abstract]", "[mh:noexp]", "[tiab:~3]", "[ tiab ]"; group 1 is its name and modifier. */
const PUBMED_TAG = String.raw`\[\s*([A-Za-z][A-Za-z /:-]{0,40}?(?::~\d{1,3})?)\s*\]`;

/** The text as tag names and type names are compared: trimmed, each run of white space one space, in lower case. */
const comparable = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();

/** The operators of a PubMed query; a word of them is no term. */
const OPERATOR = /^(?:AND|OR|NOT)$/;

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

/** What Europe PMC searches for a PubMed tag (long forms and aliases as PubMed's esearch accepts them, 2026-11-16). */
const TAG_NAMES: Record<string, "tiab" | "ti" | "au" | "pt" | "ta" | "la" | "dp" | "pmid"> = {
  tiab: "tiab",
  "title/abstract": "tiab",
  ti: "ti",
  title: "ti",
  au: "au",
  author: "au",
  auth: "au",
  pt: "pt",
  "publication type": "pt",
  ptyp: "pt",
  ta: "ta",
  journal: "ta",
  jour: "ta",
  "journal name": "ta",
  la: "la",
  language: "la",
  lang: "la",
  dp: "dp",
  pdat: "dp",
  "publication date": "dp",
  "date - publication": "dp",
  pmid: "pmid",
  uid: "pmid",
};

/**
 * Publication types PUB_TYPE counts as PubMed's [pt] does. Left out: types PubMed explodes
 * into narrower ones that Europe PMC keeps apart, such as Clinical Trial (4,148 records with
 * creatine in title or abstract in PubMed, 2,370 in Europe PMC) and Controlled Clinical Trial (3,234, 369).
 */
const PUBLICATION_TYPES = new Map(
  [
    "Randomized Controlled Trial",
    "Meta-Analysis",
    "Systematic Review",
    "Review",
    "Case Reports",
    "Observational Study",
    "Comparative Study",
    "Multicenter Study",
    "Practice Guideline",
    "Guideline",
    "Letter",
    "Editorial",
    "Comment",
    "Journal Article",
    "Retracted Publication",
  ].map((t) => [t.toLowerCase(), t]),
);

/**
 * Languages LANG counts as PubMed's [la] does, by name and by the 3-letter code PubMed takes too. Europe PMC
 * keeps one language per record, so a record in English and Spanish is not found by LANG:spa: of the PubMed
 * records for creatine[tiab] AND spa[la] it tags 225 of 253, and 41 of 81 for por. Those languages are left out.
 */
const LANGUAGES = new Map([
  ["english", "eng"],
  ["eng", "eng"],
  ["german", "ger"],
  ["ger", "ger"],
  ["french", "fre"],
  ["fre", "fre"],
  ["chinese", "chi"],
  ["chi", "chi"],
  ["japanese", "jpn"],
  ["jpn", "jpn"],
  ["russian", "rus"],
  ["rus", "rus"],
  ["italian", "ita"],
  ["ita", "ita"],
]);

type QueryToken =
  | { kind: "space" | "open" | "close" | "word"; text: string }
  | { kind: "quoted"; text: string }
  | { kind: "tag"; text: string; name: string };

/** Splits a query into tokens that join back into it. Throws on an unterminated quote or unbalanced parentheses. */
function tokenize(query: string): QueryToken[] {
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
type FoundOperand = { kind: "quoted"; start: number; text: string } | { kind: "words"; start: number; words: string[] };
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
function operandOf(tokens: QueryToken[], index: number): TagOperand {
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

const COMPOUND_WORD = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+$/u;
const PLAIN_WORD = /^[\p{L}\p{N}]+$/u;
/** A wildcard term PubMed accepts: at least 4 characters before the first "*". Europe PMC rejects a leading "*" (HTTP 503). */
const WILDCARD_WORD = /^[\p{L}\p{N}]{4,}[\p{L}\p{N}*]*$/u;

/** A phrase safe to quote for Europe PMC: it ignores a "*" in a phrase (`"breast feed*"` finds what `"breast feed"` does). */
function plainPhrase(text: string): string | undefined {
  const t = text.trim().replace(/\s+/g, " ");
  return /[\p{L}\p{N}]/u.test(t) && !/[*?\\]/.test(t) ? t : undefined;
}

/**
 * Why a tag was removed from a query sent to Europe PMC, for the warning that says so:
 * - `no-field`: the tag has no Europe PMC field (`[mh]`, `[tw]`, ...);
 * - `modifier`: the tag has a modifier Europe PMC has no equivalent of (`[tiab:~3]`, `[pt:noexp]`);
 * - `unquoted-words`: it follows several unquoted words, which PubMed reads as a phrase only if its phrase index holds one;
 * - `field-syntax`: it follows Europe PMC's own `FIELD:value` syntax with no operator between (`SRC:PPR aspirin[ti]`);
 * - `after-group`: it follows a parenthesised group;
 * - `joined`: it touches the text before or after it, so what it applies to is unclear;
 * - `no-term`: no term stands before it;
 * - `phrase-wildcard`: its term is a quoted phrase with a "*", which Europe PMC ignores;
 * - `wildcard`: its term is a wildcard of fewer than 4 characters before the "*", or one this does not read;
 * - `punctuation`: its term has punctuation that was not compared (`alzheimer's`), or no letter or digit at all;
 * - `value`: its term is outside what the tag is translated for (a publication type, language or date PubMed reads otherwise,
 *   an author name of another form, an ISSN, a PMID that is no number);
 * - `unparsed`: the query could not be parsed (an unterminated quote, unbalanced parentheses), so no tag was read.
 */
export type DropCause =
  | "no-field"
  | "modifier"
  | "unquoted-words"
  | "field-syntax"
  | "after-group"
  | "joined"
  | "no-term"
  | "phrase-wildcard"
  | "wildcard"
  | "punctuation"
  | "value"
  | "unparsed";

/** A field tag {@link translateForEuropePmc} removed: the tag as written, its name (lower case, modifier included), why, and the term it applied to. */
interface DroppedTag {
  tag: string;
  name: string;
  cause: DropCause;
  /**
   * The term the tag followed, as written (a quoted phrase keeps its quotes; a group keeps its parentheses), when that was
   * clear. After Europe PMC's `FIELD:value` syntax it is the words after the last such term.
   */
  term?: string;
  /** Europe PMC's `FIELD:value` terms before the tag's term, as written (`SRC:PPR`), when it followed some. */
  lead?: string;
}

/** What a tag came to: the Europe PMC text that replaces it and its term, or why it is removed. */
type Translation = { text: string } | { cause: DropCause };

const keep = (text: string): Translation => ({ text });
const drop = (cause: DropCause): Translation => ({ cause });

/**
 * `FIELD:term` for a quoted phrase or a single word; the cause of its removal where PubMed's and Europe PMC's reading of it may differ.
 * With `wildcards`, a word may end in or contain "*" (diabet*[tiab]: 960,599 records in PubMed, 942,328 in Europe PMC with SRC:MED).
 */
function termIn(field: string, operand: FoundOperand, wildcards: boolean): Translation {
  if (operand.kind === "quoted") {
    const phrase = plainPhrase(operand.text);
    return phrase ? keep(`${field}:"${phrase}"`) : drop(operand.text.includes("*") ? "phrase-wildcard" : "punctuation");
  }
  if (operand.words.length !== 1) return drop("unquoted-words");
  const word = operand.words[0]!;
  // Without quotes Europe PMC finds 232,653 records for TITLE_ABS:il-6, against 193,835 for "il-6" (PubMed: 195,634 for il-6[tiab]).
  if (COMPOUND_WORD.test(word)) return keep(`${field}:"${word}"`);
  if (word.includes("*")) return wildcards && WILDCARD_WORD.test(word) ? keep(`${field}:${word}`) : drop("wildcard");
  if (!PLAIN_WORD.test(word)) return drop("punctuation");
  return keep(/^(?:and|or|not)$/i.test(word) ? `${field}:"${word}"` : `${field}:${word}`);
}

/**
 * The Europe PMC clause for a publication date range, as PubMed's publication date matches one ("includes both print and
 * electronic dates of publication"): a record whose first, electronic or print publication date lies in `from` to `to`
 * (both YYYY-MM-DD). It is the clause of a [dp] tag and of a search's dateRange alike. It is parenthesized, as it is an OR.
 * Preprints have FIRST_PDATE only, so for them it matches as FIRST_PDATE alone does.
 */
export function publicationDateClause(from: string, to: string): string {
  const range = `[${from} TO ${to}]`;
  return `(FIRST_PDATE:${range} OR E_PDATE:${range} OR P_PDATE:${range})`;
}

/** A PubMed [dp] date or range ("2020", "2019:2021", "2024/03") as Europe PMC dates; a day, or anything else, is undefined. */
function publicationDates(text: string): string | undefined {
  const m = /^([12]\d{3})(?:\/(\d{1,2}))?(?::([12]\d{3})(?:\/(\d{1,2}))?)?$/.exec(text);
  if (!m) return undefined;
  const from = isoDateBound(m[2] ? `${m[1]}/${m[2]}` : m[1], "from");
  const to = isoDateBound(m[3] ? (m[4] ? `${m[3]}/${m[4]}` : m[3]) : m[2] ? `${m[1]}/${m[2]}` : m[1], "to");
  if (!from || !to || from > to) return undefined;
  return publicationDateClause(from, to);
}

/** Why Europe PMC can't read a tag whatever it follows: it has no field for it, or no equivalent of its modifier. Undefined for a tag it reads. */
function unreadableTag(name: string): "no-field" | "modifier" | undefined {
  if (Object.hasOwn(TAG_NAMES, name)) return undefined;
  return Object.hasOwn(TAG_NAMES, name.split(":")[0]!) ? "modifier" : "no-field";
}

/** What Europe PMC searches for `name`[operand], or why the tag is removed where the two databases may not read it alike. */
function translateTag(name: string, operand: FoundOperand): Translation {
  const text = operand.kind === "quoted" ? operand.text : operand.words.join(" ");
  const single = operand.kind === "words" && operand.words.length === 1 ? operand.words[0] : undefined;
  const several = operand.kind === "words" && operand.words.length > 1;
  const unreadable = unreadableTag(name);
  if (unreadable) return drop(unreadable);
  const known = TAG_NAMES[name]!;
  switch (known) {
    case "tiab":
      return termIn("TITLE_ABS", operand, true);
    case "ti":
      return termIn("TITLE", operand, true);
    case "ta": {
      // The ISSN PubMed takes here is a field of its own in Europe PMC (JOURNAL:0028-0836 finds nothing).
      const journal = operand.kind === "quoted" ? plainPhrase(operand.text) : single;
      if (several) return drop("unquoted-words");
      return journal !== undefined && /^[\p{L}\p{N}][\p{L}\p{N} .&,:'()-]*$/u.test(journal) && !/^\d{4}-\d{3}[\dxX]$/.test(journal) ? keep(`JOURNAL:"${journal}"`) : drop("value");
    }
    case "au": {
      // "Kreider R" also finds "Kreider RB" in both; PubMed's quotes switch that off and Europe PMC's don't.
      if (operand.kind !== "words" || operand.words.length > 2) return drop("value");
      const [surname, initials] = operand.words;
      if (!/^\p{L}[\p{L}'-]*$/u.test(surname!) || (initials !== undefined && !/^\p{L}{1,2}$/u.test(initials))) return drop("value");
      return keep(`AUTH:"${operand.words.join(" ")}"`);
    }
    case "pt": {
      const type = PUBLICATION_TYPES.get(comparable(text));
      return type ? keep(`PUB_TYPE:"${type}"`) : drop("value");
    }
    case "la": {
      const code = several ? undefined : LANGUAGES.get(text.trim().toLowerCase());
      return code ? keep(`LANG:${code}`) : drop("value");
    }
    case "dp": {
      const dates = single === undefined ? undefined : publicationDates(single);
      return dates ? keep(dates) : drop("value");
    }
    case "pmid":
      return single !== undefined && /^\d{1,10}$/.test(single) ? keep(`(EXT_ID:${single} AND SRC:MED)`) : drop("value");
  }
}

/** The words after the last of Europe PMC's own `FIELD:value` terms (a word with a colon); all of them when there is none. */
function trailingWords(words: string[]): string[] {
  let from = words.length;
  while (from > 0 && !words[from - 1]!.includes(":")) from--;
  return words.slice(from);
}

/** The most characters of a group a warning quotes; a longer one is not, and gets no rewrite. */
const MAX_GROUP_TEXT = 200;

/** The parenthesised group that ends at token `close`, as written; undefined when it is long, or has no opening parenthesis. */
function groupBefore(tokens: QueryToken[], close: number): string | undefined {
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

/**
 * A PubMed-style query as Europe PMC should read it. Europe PMC matches bare words against full text, so
 * `tirzepatide apnea` finds 1,560 records and `TITLE_ABS:tirzepatide AND TITLE_ABS:apnea` 142 (2026-11-16);
 * a PubMed tag is therefore turned into the Europe PMC field that holds the same thing, and any
 * tag without one is removed as {@link withoutPubMedTags} does. Europe PMC's own field syntax passes through.
 * A removed tag widens the search to the full text without a word in the response saying so, so every one is
 * reported, with its cause, as a {@link DroppedTag}; {@link droppedTagWarnings} words them for the search result.
 *
 * Checked 2026-11-16 by comparing PubMed's esearch (counts, record ids and `querytranslation`) with Europe PMC
 * restricted to SRC:MED. Field names are those of Europe PMC's fields web service and Appendix 1 of its Reference Guide
 * (version 1.51, read from dev.europepmc.org; europepmc.org's own help pages answer 403). The guide lists TITLE, ABSTRACT, AUTH,
 * JOURNAL, PUB_TYPE, LANG, KW, EXT_ID and SRC; TITLE_ABS is in the web service's list only. Pairs of counts are PubMed, then Europe PMC.
 * - [tiab] → TITLE_ABS. PubMed Help: [tiab] covers title, abstract, other abstract and author keywords; TITLE_ABS covers title and
 *   abstract. For six queries Europe PMC found 91-95% of PubMed's records and none PubMed lacked (tirzepatide[tiab] AND apnea[tiab]:
 *   144, 132; 82% for the single word cognition). Of 66 records only PubMed found, 57 have a query word only among the author
 *   keywords and 8 have them in title and abstract that Europe PMC's index does not match. Adding KW doubles the count (cognition 150,668, 305,716).
 * - [ti] → TITLE: 38, 37; 286, 281; 10, 10. The few missed are records Europe PMC's index holds without their words.
 * - [au] → AUTH:"Fauci AS" (1,076, 1,075) and AUTH:"Kreider R" (233, 232); both truncate the initials. A surname alone is looser
 *   (kreider 957, 977; fauci 1,430, 1,252, as PubMed also finds "La Fauci D"). A quoted name is left out: PubMed then
 *   does not truncate, "Kreider R" finds 36 records and Europe PMC 232.
 * - [pt] → PUB_TYPE, for the types of {@link PUBLICATION_TYPES} (creatine[tiab] AND: Randomized Controlled Trial 2,872, 2,874;
 *   Review 3,655, 3,480; Case Reports 5,394, 5,281). PubMed Help: a type includes the narrower ones in the MeSH tree.
 * - [ta] → JOURNAL, for a quoted name or one word (AND 2021[dp]: "N Engl J Med" 1,515, 1,515; "Sci Rep" 24,534, 24,534; blood 947, 948).
 *   Unquoted words may not be a journal name PubMed knows, and an ISSN is a field of its own in Europe PMC: left out.
 * - [la] → LANG for the languages of {@link LANGUAGES} (creatine[tiab] AND eng[la]: 50,347, 49,012).
 * - [dp] → {@link publicationDateClause}: FIRST_PDATE, E_PDATE or P_PDATE in the range, for a year, a month or a range of them
 *   (creatine[tiab] AND 2024[dp] 2,046, 1,990; 2024/03[dp] 197, 194). PubMed Help: "Date range searching includes both print and
 *   electronic dates of publication, except for electronic publication dates occurring after the print publication date"; PMID 39680131
 *   (online 2024-12-16, print 2025-07-01) is found by 2024[dp] and by 2025[dp]. FIRST_PDATE alone finds 1,777 of the 2,046 and
 *   135 of the 197; for tirzepatide[tiab] AND 2025[dp] PubMed finds 901, the three fields 829 and FIRST_PDATE 770 (with SRC:MED; 2026-11-16).
 *   Preprints have FIRST_PDATE only: SRC:PPR finds the same with either, 145 for creatine in 2024 and 57 for tirzepatide in 2025.
 *   A day is left out: Europe PMC keeps an issue date to the month (13, 8). The dateRange of a search is the same clause, for the same reason.
 * - [pmid] and [uid] → EXT_ID with SRC:MED (3, 3 for three PMIDs).
 * Not translated: [mh] (and [mesh], [MeSH Terms]). Europe PMC has no MeSH field; KW holds MeSH headings and author
 * keywords, and PubMed explodes a heading: "Sleep Apnea Syndromes"[mh] finds 50,220 records and KW 17,963 (with
 * tirzepatide[tiab], 54 and 2); only a heading with no narrower ones agrees (33,086, 32,313). Preprints carry no MeSH.
 *
 * What is removed as before, its words left to match anywhere: several unquoted words before a tag, other than a surname with
 * initials before [au] and a publication type's name before [pt] (PubMed Help: "will attempt to search those terms
 * as a phrase"; `sleep apnea[tiab]` is the phrase "sleep apnea"[Title/Abstract], `creatine cognition[tiab]` is creatine mapped to MeSH
 * and words anywhere, AND "cognition"[Title/Abstract]), a tag after a parenthesised group (PubMed ignores it:
 * `(tirzepatide OR semaglutide)[tiab]` has no [Title/Abstract] in its translation), a quoted phrase with "*" (Europe PMC ignores
 * the "*": 1,048 records for TITLE_ABS:"breast feed*", PubMed's 15,911), a wildcard of fewer than 4 characters, a modifier
 * ([tiab:~3], [pt:noexp]) and a tag on a term this can't read with certainty. A query that can't be parsed (an unterminated
 * quote, unbalanced parentheses) is returned without its tags.
 */
export function translateForEuropePmc(query: string): { query: string; dropped: DroppedTag[] } {
  try {
    const tokens = tokenize(query);
    const replaced = new Map<number, { to: number; text: string }>();
    const dropped: DroppedTag[] = [];
    tokens.forEach((token, i) => {
      if (token.kind !== "tag") return;
      const operand = operandOf(tokens, i);
      const lose = (cause: DropCause, term?: string, lead?: string): void => {
        dropped.push({ tag: token.text, name: token.name, cause, ...(term ? { term } : {}), ...(lead ? { lead } : {}) });
      };
      // A tag with no Europe PMC field, or a modifier it has no equivalent of, is removed whatever it follows, and no way of
      // writing the query around it would keep it.
      const unreadable = unreadableTag(token.name);
      if (operand.kind === "none") return lose(unreadable ?? "no-term");
      if (operand.kind === "ambiguous") {
        const group = operand.close === undefined ? undefined : groupBefore(tokens, operand.close);
        return lose(unreadable ?? (operand.after === "group" ? "after-group" : "joined"), group);
      }
      // After Europe PMC's own `FIELD:value` terms, the words that follow the last one are the tag's term; the others are not.
      const words = operand.kind === "words" ? operand.words : [];
      const run = words.length > 1 ? trailingWords(words) : words;
      const lead = run.length < words.length ? words.slice(0, words.length - run.length).join(" ") : undefined;
      const term = operand.kind === "quoted" ? `"${operand.text}"` : run.join(" ");
      // A word, quote or parenthesis glued to the tag ("a[tiab]b") would join the field's value or the term after it.
      const next = tokens[i + 1]?.kind;
      if (next === "word" || next === "quoted" || next === "open") return lose(unreadable ?? "joined", term);
      // The tag sits on a `FIELD:value` term of Europe PMC's own, which is searched as it is: that term is all there is to say.
      if (words.length > 1 && run.length === 0) return lose("punctuation", words.at(-1));
      const translation = translateTag(token.name, operand);
      if ("text" in translation) replaced.set(operand.start, { to: i, text: translation.text });
      else if (lead && translation.cause === "unquoted-words" && run.length < 2) lose("field-syntax", term, lead);
      else lose(translation.cause, term, lead);
    });
    let out = "";
    for (let i = 0; i < tokens.length; i++) {
      const hit = replaced.get(i);
      if (hit) {
        out += hit.text;
        i = hit.to;
      } else if (tokens[i]!.kind !== "tag") {
        out += tokens[i]!.text;
      }
    }
    const translated = out.replace(/\s{2,}/g, " ").trim();
    // Nothing left to search: the query goes as it was, its tags in it, so none of them was removed.
    return translated ? { query: translated, dropped } : { query: query.trim(), dropped: [] };
  } catch {
    const dropped = [...query.matchAll(new RegExp(PUBMED_TAG, "g"))].map(
      (m): DroppedTag => ({ tag: m[0], name: comparable(m[1]!), cause: "unparsed" }),
    );
    return { query: withoutPubMedTags(query), dropped };
  }
}

/** {@link translateForEuropePmc}'s query alone. */
export function toEuropePmcQuery(query: string): string {
  return translateForEuropePmc(query).query;
}

/**
 * The names with a hyphen that Europe PMC would read as separate words: unquoted words of the query, as it is sent
 * there, that have a letter, a hyphen and a digit or a part of fewer than 4 characters (`TB-500`, `SS-31`, `MOTS-c`,
 * `IL-6`; not `slow-wave`, `SGLT2` or `KPV`). A name inside quotes, one a tag limits to a field (`il-6[tiab]` is sent as
 * `TITLE_ABS:"il-6"`) and Europe PMC's own `FIELD:value` syntax are not. Each name once, in order; none for a query that
 * can't be parsed.
 *
 * Europe PMC reads the hyphen as a space (checked 2026-11-28: `TB-500` finds 87,494 records, `TB AND 500` 87,496, `"TB-500"`
 * 121; `SS-31` 375,947 and `SS 31` 375,957) and searches the full text, so such a name finds every record that holds its
 * parts. A name with no hyphen reads the same quoted or not: `SGLT2`, `BRCA1`, `HbA1c`, `KPV`, `TB` and `ALS` found
 * 51,726, 96,010, 211,822, 574, 386,110 and 179,390 records either way (same day).
 */
export function unquotedHyphenNames(query: string): string[] {
  let tokens: QueryToken[];
  try {
    tokens = tokenize(translateForEuropePmc(query).query);
  } catch {
    return [];
  }
  const names = new Map<string, string>();
  for (const token of tokens) {
    if (token.kind !== "word") continue;
    const word = token.text.replace(/[.,;]+$/, "");
    if (!COMPOUND_WORD.test(word) || !/\p{L}/u.test(word) || !word.split("-").some((part) => /\d/.test(part) || part.length < 4)) continue;
    if (!names.has(word.toLowerCase())) names.set(word.toLowerCase(), word);
  }
  return [...names.values()];
}

/** Tags for MeSH headings: Europe PMC has no field for them (see {@link toEuropePmcQuery}). */
const MESH_TAGS: ReadonlySet<string> = new Set(["mh", "mesh", "mesh terms", "majr", "mesh major topic"]);

/** The most tags a search names in its warnings, so that a query with many removed tags can't fill the result. */
const MAX_TAG_WARNINGS = 5;

/** A quoted phrase or a group, or else the words, as the phrase they would be, for a warning. */
const asPhrase = (term: string): string => (term.startsWith('"') || term.startsWith("(") ? term : quote(term));

/**
 * Whether Europe PMC reads a suggested way of writing a tag in full: nothing in it is removed. Every rewrite a warning
 * suggests passes this, so that the advice never leads to another warning.
 */
const reads = (rewrite: string): boolean => translateForEuropePmc(rewrite).dropped.length === 0;

/** `rewrite` if Europe PMC reads it in full, else undefined. */
const readable = (rewrite: string | undefined): string | undefined => (rewrite !== undefined && reads(rewrite) ? rewrite : undefined);

/** The words as the quoted phrase before `tag`, in front of the `FIELD:value` terms they came after: `SRC:PPR AND "aspirin ibuprofen"[ti]`. */
const phraseBefore = (words: string[], tag: string, lead: string | undefined): string | undefined => {
  const phrase = plainPhrase(words.join(" "));
  return phrase === undefined ? undefined : `${lead ? `${lead} AND ` : ""}"${phrase}"${tag}`;
};

/**
 * The group with `tag` after each of its terms (a quoted phrase, a word that is no operator, unless a tag follows it
 * already). Undefined for a group with no term, and, for a tag whose term is a name (`names`: an author or a journal),
 * for one where two terms stand side by side with no operator between (`(Kreider R OR Smith J)[au]`,
 * `(N Engl J Med OR Lancet)[ta]`): tagging each word would make an initial an author of its own, or a word a journal.
 * Words of a title or abstract tag stay tagged one by one (`(sleep apnea OR cpap)[ti]`), as each is a word of the field.
 */
function tagEachTerm(group: string, tag: string, names: boolean): string | undefined {
  let tokens: QueryToken[];
  try {
    tokens = tokenize(group);
  } catch {
    return undefined;
  }
  let out = "";
  let terms = 0;
  // What the last token other than a space was: a term (or a tag or group that ends one) or something a term may follow.
  let afterTerm = false;
  for (const [i, token] of tokens.entries()) {
    out += token.text;
    if (token.kind === "space") continue;
    const isOperator = token.kind === "word" && OPERATOR.test(token.text);
    const isTerm = token.kind === "quoted" || (token.kind === "word" && !isOperator);
    if (isTerm && afterTerm && names) return undefined;
    afterTerm = isTerm || token.kind === "tag" || token.kind === "close";
    if (!isTerm) continue;
    terms++;
    if (tokens.slice(i + 1).find((t) => t.kind !== "space")?.kind !== "tag") out += tag;
  }
  return terms > 0 ? out : undefined;
}

/**
 * The warning for one removed tag, worded for its cause: what Europe PMC does with the tag (nothing), what that
 * does to the search (the words it followed match anywhere in the full text), and how to write it so that it is read,
 * where a way is known that {@link reads} confirms.
 */
function droppedTagWarning({ tag, name, cause, term, lead }: DroppedTag): string {
  const base = name.split(":")[0]!;
  const kind = Object.hasOwn(TAG_NAMES, base) ? TAG_NAMES[base] : undefined;
  // A `FIELD:value` term is searched as the field search it is, not as words in the full text.
  const fieldTerm = term !== undefined && !term.startsWith('"') && !term.startsWith("(") && term.split(" ").some((word) => word.includes(":"));
  const effect = term && !fieldTerm ? `, so ${asPhrase(term)} matched anywhere in the full text` : "";
  const head = `${tag} was ignored on europepmc: `;
  const sentence = (text: string | undefined): string => (text ? ` ${text.replace(/^./, (c) => c.toUpperCase())}.` : "");
  switch (cause) {
    case "no-field":
      return `${head}Europe PMC has no ${MESH_TAGS.has(base) ? "MeSH field" : "field for it"}${effect}.`;
    case "modifier":
      return `${head}Europe PMC has no equivalent of its ":${name.slice(name.indexOf(":") + 1)}" modifier${effect}.`;
    case "unquoted-words": {
      // The words are those after any `FIELD:value` term (the term), and are written after it, joined by AND.
      const words = term?.split(" ") ?? [];
      const before = lead ? `${lead} AND ` : "";
      const phrase = readable(phraseBefore(words, tag, lead));
      const each = kind === "ta" ? undefined : readable(`${before}${words.map((w) => `${w}${tag}`).join(" AND ")}`);
      const eachExample = each && words.length <= 4 ? `${each} for each word` : undefined;
      const writes = [phrase && `${phrase} for the phrase`, eachExample].filter(Boolean).join(", or ");
      const advice = writes ? `write ${writes}${each && !eachExample ? ", or tag each word" : ""}` : each ? "tag each word" : undefined;
      return `${head}it follows several unquoted words${effect}.${sentence(advice)}`;
    }
    case "field-syntax": {
      const fix = term && lead ? readable(`${lead} AND ${term}${tag}`) : undefined;
      return `${head}it follows Europe PMC field syntax (${lead?.split(" ").at(-1)}) with no operator between${effect}.${sentence(fix && `put AND between them: ${fix}`)}`;
    }
    case "after-group": {
      const fix = term ? readable(tagEachTerm(term, tag, kind === "au" || kind === "ta")) : undefined;
      return `${head}it follows a parenthesised group.${sentence(fix && `tag each term inside the group instead: ${fix}`)}`;
    }
    case "joined":
      return `${head}it touches the text before or after it, so what it applies to is unclear. Put a space or an operator between terms.`;
    case "no-term":
      return `${head}no term stands before it for it to apply to.`;
    case "phrase-wildcard": {
      const fix = term ? readable(`${term.replace(/\*+/g, "").replace(/\s{2,}/g, " ").replace(/^"\s+|\s+"$/g, '"')}${tag}`) : undefined;
      return `${head}Europe PMC ignores a * inside a quoted phrase${effect}.${sentence(fix && `write the phrase without the *: ${fix}`)}`;
    }
    case "wildcard":
      return `${head}it takes a wildcard only with at least 4 letters or digits before the first *${effect}.`;
    case "punctuation": {
      // Never a `FIELD:value` term in a phrase: Europe PMC would read the whole phrase as words.
      const quoted = term && !term.startsWith('"') && !term.includes(":") ? readable(phraseBefore([term], tag, undefined)) : undefined;
      return `${head}it does not translate a term with punctuation such as ' or : or with nothing to search for${effect}.${sentence(quoted && `quote it to tag it: ${quoted}`)}`;
    }
    case "value": {
      const reasons: Record<string, string> = {
        au: "it is read only after a surname with up to two initials, not quoted (Kreider R[au])",
        ta: "it is read only for a quoted journal name or one word, and not for an ISSN",
        pt: `it is read only for the publication types ${joinList([...PUBLICATION_TYPES.values()])}`,
        la: `it is read only for ${joinList([...LANGUAGES.keys()].filter((k) => k.length > 3).map((k) => k[0]!.toUpperCase() + k.slice(1)))}`,
        dp: "it is read only for a year, a month or a range of them (2024, 2024/03, 2019:2021); use the dateRange parameter for a day",
        pmid: "it is read only for a PMID, a number of up to 10 digits",
      };
      return `${head}${(kind && reasons[kind]) ?? "it is not read for this term"}${effect}.`;
    }
    case "unparsed":
      return `${head}the query has an unterminated quote or unbalanced parentheses, so no tag could be read. Close every quote and parenthesis.`;
  }
}

/**
 * One warning for each tag {@link translateForEuropePmc} removed, worded for its cause (see {@link DropCause}), the same
 * warning once however often it comes, and at most {@link MAX_TAG_WARNINGS} of them followed by a count of the rest.
 */
export function droppedTagWarnings(dropped: DroppedTag[]): string[] {
  // A warning is a function of the tag as written, its cause and its term, so tags alike in these are one; only the ones named are worded.
  const distinct = new Map<string, DroppedTag>();
  for (const tag of dropped) {
    const key = JSON.stringify([tag.tag, tag.cause, tag.term, tag.lead]);
    if (!distinct.has(key)) distinct.set(key, tag);
  }
  const named = [...distinct.values()].slice(0, MAX_TAG_WARNINGS).map(droppedTagWarning);
  const rest = distinct.size - named.length;
  return rest > 0 ? [...named, `${rest} more tags were ignored on europepmc.`] : named;
}

/**
 * Whether the query has Europe PMC's own `FIELD:value` syntax (`SRC:PPR`, `TITLE_ABS:sleep`, `FIRST_PDATE:[2020 TO 2021]`): a word
 * with a letter-and-underscore name before a colon and a value right after it. PubMed reads such a term as words, so the
 * totals of the two databases are of two different searches. A word that only ends in a colon (`peptides: TB-500`) is
 * punctuation, not a field. False for a query that can't be parsed.
 */
export function hasEuropePmcSyntax(query: string): boolean {
  try {
    const tokens = tokenize(query);
    return tokens.some(
      (token, i) =>
        token.kind === "word" && (/^[A-Za-z_]+:\S/.test(token.text) || (/^[A-Za-z_]+:$/.test(token.text) && tokens[i + 1]?.kind === "quoted")),
    );
  } catch {
    return false;
  }
}
