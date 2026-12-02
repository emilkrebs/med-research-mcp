/**
 * The warnings for the PubMed field tags that Europe PMC's translation of a query removes (see translateForEuropePmc in
 * europepmc-query.ts): what the removal does to the search, and how to write the tag so that it is read.
 */

import { joinList, quote } from "../prose.js";
import { LANGUAGES, PUBLICATION_TYPES, TAG_NAMES, plainPhrase, translateForEuropePmc, type DroppedTag } from "./europepmc-query.js";
import { OPERATOR, tokenize, type QueryToken } from "./pubmed-query.js";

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
  return phrase === undefined ? undefined : `${lead ? `${lead} AND ` : ""}${quote(phrase)}${tag}`;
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
 * What to write instead of a tag that follows several unquoted words (`words`, after any `lead` of `FIELD:value` terms,
 * which the rewrite repeats before them, joined by AND): the words as a phrase, or each one tagged, as far as
 * {@link reads} confirms Europe PMC reads the rewrite in full. Undefined when no rewrite is.
 */
function unquotedWordsAdvice(words: string[], tag: string, lead: string | undefined, kind: string | undefined): string | undefined {
  const before = lead ? `${lead} AND ` : "";
  const phrase = readable(phraseBefore(words, tag, lead));
  const each = kind === "ta" ? undefined : readable(`${before}${words.map((w) => `${w}${tag}`).join(" AND ")}`);
  const eachExample = each && words.length <= 4 ? `${each} for each word` : undefined;
  const writes = [phrase && `${phrase} for the phrase`, eachExample].filter(Boolean).join(", or ");
  return writes ? `write ${writes}${each && !eachExample ? ", or tag each word" : ""}` : each ? "tag each word" : undefined;
}

/** What each tag with a value that is not read is read for, in the words of the warning (by the tag's kind). */
const VALUE_REASONS: Readonly<Record<string, string>> = {
  au: "it is read only after a surname with up to two initials, not quoted (Kreider R[au])",
  ta: "it is read only for a quoted journal name or one word, and not for an ISSN",
  pt: `it is read only for the publication types ${joinList([...PUBLICATION_TYPES.values()])}`,
  la: `it is read only for ${joinList([...LANGUAGES.keys()].filter((k) => k.length > 3).map((k) => k[0]!.toUpperCase() + k.slice(1)))}`,
  dp: "it is read only for a year, a month or a range of them (2024, 2024/03, 2019:2021); use the dateRange parameter for a day",
  pmid: "it is read only for a PMID, a number of up to 10 digits",
};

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
    case "unquoted-words":
      // The words are those after any `FIELD:value` term (the term), and are written after it, joined by AND.
      return `${head}it follows several unquoted words${effect}.${sentence(unquotedWordsAdvice(term?.split(" ") ?? [], tag, lead, kind))}`;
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
    case "value":
      return `${head}${(kind && VALUE_REASONS[kind]) ?? "it is not read for this term"}${effect}.`;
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
