/** Telling an article from its landing page, and how much text counts as a full text at all. */

/** Extracted text shorter than this is treated as a paywall stub / failed extraction. */
export const MIN_FULLTEXT_CHARS = 500;
/**
 * Text an HTML page must hold besides its abstract, front and back matter to count
 * as full text, about 300 words. arXiv's abstract page for 10.48550/arXiv.1706.03762
 * converted to 2,357 characters, abstract and metadata only, and passed the
 * 500-character check as full text (2026-10-20).
 */
const MIN_BODY_CHARS = 2000;
/** The most of an "Abstract" section taken for the abstract: past it, the page has nested its body under that heading. */
const MAX_ABSTRACT_CHARS = 3000;

/** Sections a publisher's page adds that are never the article: dropped from the text. */
const UNRELATED_SECTION =
  /^(?:similar (?:content|articles)|related (?:content|articles)|recommended articles|more like this|you may also like|people also read|cited by|citing articles)\b/i;
/** Front and back matter: kept in the text, not counted as article body. */
const NOT_BODY_SECTION =
  /^(?:references?|bibliography|literature cited|key ?words?|highlights|metrics|about this article|cite this article|rights and permissions|author information|additional information|ethics declarations|supplementary (?:information|material|data)|footnotes?)\b/i;
const ABSTRACT_SECTION = /^(?:abstract|summary)\b/i;
/** An abstract as a paragraph of its own: "Abstract: …", arXiv's "> Abstract:…", "**Abstract.** …". */
const ABSTRACT_PARAGRAPH = /^(?:>\s*)?(?:\*\*|__)?(?:abstract|summary)(?:\*\*|__)?\s*[:.]/i;

/** A page converted to markdown, and how much of it is article body. */
interface PageText {
  /** The markdown without the unrelated sections. */
  markdown: string;
  /** Visible characters outside the abstract, front and back matter. */
  body: number;
  /** Visible characters of the abstract the page labels, or null when it labels none. */
  abstract: number | null;
}

/** Text as a reader sees it: no link targets, images, emphasis, quote or list markers. */
function visibleText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:>\s*)+/, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
    .replace(/[*_`|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Split a page's markdown into article body, abstract, and front and back matter
 * (references, keywords, author information, …) by its headings, dropping sections
 * that aren't the article at all (similar or recommended articles, citing articles).
 * A section runs to the next heading of the same or a higher level.
 */
export function readPage(markdown: string): PageText {
  const kept: string[] = [];
  let body = 0;
  let abstract: number | null = null;
  /** Level of the unrelated section being dropped. */
  let dropping: number | null = null;
  /** The abstract or front/back-matter section being read. */
  let region: { kind: "abstract" | "matter"; level: number } | null = null;
  for (const line of markdown.split("\n")) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const title = visibleText(heading[2]!).replace(/^[\d.]+\s+/, "");
      if (dropping !== null && level <= dropping) dropping = null;
      if (region && level <= region.level) region = null;
      if (dropping === null && UNRELATED_SECTION.test(title)) {
        dropping = level;
      } else if (!region && ABSTRACT_SECTION.test(title)) {
        region = { kind: "abstract", level };
        abstract ??= 0;
      } else if (!region && NOT_BODY_SECTION.test(title)) {
        region = { kind: "matter", level };
      }
      if (dropping === null) kept.push(line);
      continue;
    }
    if (dropping !== null) continue;
    kept.push(line);
    const chars = visibleText(line).length;
    if (region?.kind === "abstract") abstract = (abstract ?? 0) + chars;
    else if (region) continue;
    else if (abstract === null && ABSTRACT_PARAGRAPH.test(line.trim())) abstract = chars;
    else body += chars;
  }
  return { markdown: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), body, abstract };
}

/**
 * Whether a page holds the article rather than its landing page: at least
 * {@link MIN_BODY_CHARS} of text besides the abstract and front and back matter.
 * When the page labels no abstract, the known abstract's length is taken off the
 * body; an "Abstract" section longer than any abstract counts as body past
 * {@link MAX_ABSTRACT_CHARS}.
 */
export function isArticleBody(page: PageText, knownAbstract: string | undefined): boolean {
  const spill = Math.max(0, (page.abstract ?? 0) - MAX_ABSTRACT_CHARS);
  const unlabeled = page.abstract === null ? (knownAbstract?.length ?? 0) : 0;
  return page.body + spill - unlabeled >= MIN_BODY_CHARS;
}
