/** Fetching a URL and turning its body into the text of an article, or saying why it yielded none. */

import { cleanPdfText } from "../pdf-text.js";
import { BlockedUrlError } from "../public-fetch.js";
import { isArticleBody, MIN_FULLTEXT_CHARS, readPage } from "./article-page.js";
import type { FetchedResource, FulltextDeps } from "./deps.js";
import { defaultFetchUrl } from "./fetch-url.js";
import { defaultHtmlToMarkdown } from "./html-markdown.js";
import { defaultJatsToMarkdown } from "./jats-markdown.js";
import { defaultPdfToText } from "./pdf-to-text.js";
import { isEuropePmcFullTextUrl } from "./routes.js";
import type { Miss, Source } from "./sources.js";

const FULLTEXT_TIMEOUT_MS = 20_000;

/** A text extracted from a body. */
export interface Extracted {
  fulltext: string;
  format: "markdown" | "pdf";
  /** Said with the text: that it is a machine translation. */
  warning?: string;
}

/** What a body is fetched and read with: the injectable seams of `FulltextDeps`, or their defaults. */
export interface Extraction {
  fetchUrl: NonNullable<FulltextDeps["fetchUrl"]>;
  timeoutMs: number;
  htmlToMarkdown: NonNullable<FulltextDeps["htmlToMarkdown"]>;
  jatsToMarkdown: NonNullable<FulltextDeps["jatsToMarkdown"]>;
  pdfToText: NonNullable<FulltextDeps["pdfToText"]>;
}

export function extractionOf(deps: FulltextDeps): Extraction {
  return {
    fetchUrl: deps.fetchUrl ?? defaultFetchUrl,
    timeoutMs: deps.timeoutMs ?? FULLTEXT_TIMEOUT_MS,
    htmlToMarkdown: deps.htmlToMarkdown ?? defaultHtmlToMarkdown,
    jatsToMarkdown: deps.jatsToMarkdown ?? defaultJatsToMarkdown,
    pdfToText: deps.pdfToText ?? defaultPdfToText,
  };
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Fetch a URL and turn its body into text, or say why it yielded none. `knownAbstract` is asked for only when an HTML
 * page needs it to tell the article from its landing page (see {@link isArticleBody}).
 */
export async function extractText(
  url: string,
  source: Source,
  { fetchUrl, timeoutMs, htmlToMarkdown, jatsToMarkdown, pdfToText }: Extraction,
  knownAbstract: () => Promise<string | undefined>,
): Promise<Extracted | Miss> {
  let res: FetchedResource;
  try {
    res = await fetchUrl(url, timeoutMs);
  } catch (err) {
    return { source, kind: err instanceof BlockedUrlError && err.reason === "address" ? "refused" : "unreachable" };
  }
  if (!res.ok) return { source, kind: "status", status: res.status, host: hostOf(res.finalUrl) ?? hostOf(url) };
  try {
    if (res.bytes) {
      // Cleaned here, before the text is cached or kept for the next part, so that totalChars and offset count the
      // text a caller reads (see cleanPdfText).
      const text = cleanPdfText(await pdfToText(res.bytes));
      return text.length >= MIN_FULLTEXT_CHARS ? { fulltext: text, format: "pdf" } : { source, kind: "no-text" };
    }
    if (res.text != null) {
      if (isEuropePmcFullTextUrl(url)) {
        // "" when Europe PMC has the article only as an abstract (see defaultJatsToMarkdown).
        const md = (await jatsToMarkdown(res.text)).trim();
        return md.length >= MIN_FULLTEXT_CHARS ? { fulltext: md, format: "markdown" } : { source, kind: "abstract-only" };
      }
      const page = readPage((await htmlToMarkdown(res.text, res.finalUrl)).trim());
      if (page.markdown.length < MIN_FULLTEXT_CHARS) return { source, kind: "no-text" };
      if (!isArticleBody(page, await knownAbstract())) return { source, kind: "abstract-only" };
      return { fulltext: page.markdown, format: "markdown" };
    }
  } catch {
    /* an extraction library failed on this body */
  }
  return { source, kind: "no-text" };
}
