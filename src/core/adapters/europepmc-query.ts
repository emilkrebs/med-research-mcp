/**
 * Europe PMC's reading of a PubMed query: the field tags of PubMed translated into the Europe PMC fields that hold the
 * same thing, or removed. The warning for each tag removed is in europepmc-query-warnings.ts, and the tokenizer that reads
 * a query's terms, quotes and tags in pubmed-query.ts, which the check for unquoted hyphenated names reads a query with too.
 */

import { isoDateBound } from "./dates.js";
import { comparable, groupBefore, operandOf, PUBMED_TAG, tokenize, type FoundOperand, type QueryToken } from "./pubmed-query.js";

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
export const TAG_NAMES: Record<string, "tiab" | "ti" | "au" | "pt" | "ta" | "la" | "dp" | "pmid"> = {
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
export const PUBLICATION_TYPES = new Map(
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
export const LANGUAGES = new Map([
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

const COMPOUND_WORD = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+$/u;
const PLAIN_WORD = /^[\p{L}\p{N}]+$/u;
/** A wildcard term PubMed accepts: at least 4 characters before the first "*". Europe PMC rejects a leading "*" (HTTP 503). */
const WILDCARD_WORD = /^[\p{L}\p{N}]{4,}[\p{L}\p{N}*]*$/u;

/** A phrase safe to quote for Europe PMC: it ignores a "*" in a phrase (`"breast feed*"` finds what `"breast feed"` does). */
export function plainPhrase(text: string): string | undefined {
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
export interface DroppedTag {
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

/** What became of one tag of a query: the Europe PMC text that replaces it and its term (which starts at token `start`), or why it is removed. */
type TagOutcome = { replace: { start: number; text: string } } | { drop: Omit<DroppedTag, "tag" | "name"> };

const lose = (cause: DropCause, term?: string, lead?: string): TagOutcome => ({
  drop: { cause, ...(term ? { term } : {}), ...(lead ? { lead } : {}) },
});

/** What becomes of the tag at token `i` of the query. */
function readTag(tokens: QueryToken[], i: number, tag: Extract<QueryToken, { kind: "tag" }>): TagOutcome {
  const operand = operandOf(tokens, i);
  // A tag with no Europe PMC field, or a modifier it has no equivalent of, is removed whatever it follows, and no way of
  // writing the query around it would keep it.
  const unreadable = unreadableTag(tag.name);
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
  const translation = translateTag(tag.name, operand);
  if ("text" in translation) return { replace: { start: operand.start, text: translation.text } };
  if (lead && translation.cause === "unquoted-words" && run.length < 2) return lose("field-syntax", term, lead);
  return lose(translation.cause, term, lead);
}

/** The tokens as text, each translated tag in the place of the term it applies to, and the tags that were removed gone. */
function joinTokens(tokens: QueryToken[], replaced: ReadonlyMap<number, { to: number; text: string }>): string {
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
  return out;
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
      const outcome = readTag(tokens, i, token);
      if ("replace" in outcome) replaced.set(outcome.replace.start, { to: i, text: outcome.replace.text });
      else dropped.push({ tag: token.text, name: token.name, ...outcome.drop });
    });
    const translated = joinTokens(tokens, replaced).replace(/\s{2,}/g, " ").trim();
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
