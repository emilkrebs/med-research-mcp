/** The `abstractMaxChars` cap on the abstracts of search results. */

import type { GradedArticle } from "../types.js";

/** The text up to `budget` characters, ended at the last word boundary within it (cut where it stands if there is none). */
function cutAtWord(text: string, budget: number): string {
  if (budget <= 0) return "";
  const head = text.slice(0, budget);
  // Between words already when the next character is a space; otherwise back up to the last space in the head.
  const boundary = /\s/.test(text[budget]!) ? budget : head.search(/\s\S*$/);
  // A single word longer than the budget has no boundary: cut it, but not through a surrogate pair.
  const cut = boundary > 0 ? head.slice(0, boundary) : head.replace(/[\uD800-\uDBFF]$/, "");
  return cut.trimEnd();
}

/**
 * The article with its abstract cut to at most `max` characters, the "…" that ends it included, and
 * `abstractTruncated` set. An abstract that fits is left alone, and so is an `abstractTruncated` the adapter
 * set: it is never cleared. `max` 0 leaves the abstract out; the flag still says the article had one.
 */
export function capAbstract(article: GradedArticle, max: number): GradedArticle {
  if (!article.abstract || article.abstract.length <= max) return article;
  const kept = cutAtWord(article.abstract, max - 1);
  const capped: GradedArticle = { ...article, abstractTruncated: true };
  if (kept) capped.abstract = `${kept}…`;
  else delete capped.abstract;
  return capped;
}
