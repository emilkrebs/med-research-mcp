import { MIN_FULLTEXT_CHARS } from "./article-page.js";

/**
 * Convert a JATS XML article (as Europe PMC's full-text API returns it) to
 * markdown: title, abstract, then the body's sections as headings, paragraphs,
 * lists, tables (row by row), formulas (one readable form each), figure
 * captions and scanned-article OCR text. Reference lists are left out, and so
 * are sections that would print nothing but their heading.
 *
 * Returns "" when the body holds less than {@link MIN_FULLTEXT_CHARS}: an
 * article Europe PMC has only as an abstract must not pass for full text.
 */
export async function defaultJatsToMarkdown(xml: string): Promise<string> {
  const { JSDOM } = await import("jsdom");
  const doc = new JSDOM(xml, { contentType: "text/xml" }).window.document;
  const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
  const child = (el: Element, name: string): Element | undefined => [...el.children].find((c) => c.localName === name);

  /** TeX source without the LaTeX document wrapper PMC puts around it. */
  const tex = (el: Element): string => {
    const source = el.textContent ?? "";
    return (/\\begin\{document\}([\s\S]*?)\\end\{document\}/.exec(source)?.[1] ?? source).trim();
  };
  /** Text of inline content, with each formula in one form (TeX if present, else MathML text). */
  const inline = (node: Node): string => {
    if (node.nodeType === 3) return node.nodeValue ?? "";
    if (node.nodeType !== 1) return "";
    const el = node as Element;
    switch (el.localName) {
      case "alternatives": {
        const preferred = child(el, "tex-math") ?? child(el, "math");
        return preferred ? inline(preferred) : "";
      }
      case "tex-math":
        return ` ${tex(el)} `;
      case "graphic":
      case "inline-graphic":
        return "";
      default:
        return [...el.childNodes].map(inline).join("");
    }
  };
  /** "*Table 1. Caption*", without doubling a label's own period. */
  const caption = (el: Element): string => {
    const label = child(el, "label");
    const text = child(el, "caption");
    const parts = [label ? squash(inline(label)).replace(/[.:]$/, "") : "", text ? squash(inline(text)) : ""].filter(Boolean);
    return parts.length > 0 ? `*${parts.join(". ")}*` : "";
  };

  /** Block-level elements: a paragraph that contains one is split around it. */
  const BLOCKS = new Set(["sec", "p", "list", "table-wrap", "fig", "disp-formula", "preformat", "boxed-text", "disp-quote"]);
  const render = (el: Element, depth: number, out: string[]): void => {
    switch (el.localName) {
      case "sec": {
        // Europe PMC wraps the reference list in a section of its own, titled "References".
        if (el.getAttribute("sec-type") === "ref-list") return;
        const heading = child(el, "title");
        const content: string[] = [];
        for (const c of el.children) if (c !== heading) render(c, depth + 1, content);
        // A heading over nothing, such as "Supplementary Materials" over files, is left out.
        if (content.length === 0) return;
        if (heading) out.push(`${"#".repeat(Math.min(depth, 6))} ${squash(inline(heading))}`);
        out.push(...content);
        return;
      }
      case "title":
      case "label":
      case "caption":
        return; // printed by their parent
      case "p": {
        let buffer = "";
        const flush = (): void => {
          if (squash(buffer)) out.push(squash(buffer));
          buffer = "";
        };
        for (const node of el.childNodes) {
          if (node.nodeType === 1 && BLOCKS.has((node as Element).localName)) {
            flush();
            render(node as Element, depth, out);
          } else {
            buffer += inline(node);
          }
        }
        flush();
        return;
      }
      case "list":
        for (const item of el.children) if (item.localName === "list-item") out.push(`- ${squash(inline(item))}`);
        return;
      case "table-wrap": {
        const head = caption(el);
        if (head) out.push(head);
        for (const table of el.querySelectorAll("table")) {
          const rows = [...table.querySelectorAll("tr")].map((tr) =>
            [...tr.children].filter((c) => c.localName === "td" || c.localName === "th").map((c) => squash(inline(c)).replace(/\|/g, "\\|")),
          );
          if (rows.length === 0) continue;
          const lines = rows.map((cells) => `| ${cells.join(" | ")} |`);
          lines.splice(1, 0, `|${" --- |".repeat(Math.max(1, rows[0]!.length))}`);
          out.push(lines.join("\n"));
        }
        const foot = child(el, "table-wrap-foot");
        if (foot && squash(inline(foot))) out.push(squash(inline(foot)));
        return;
      }
      case "fig": {
        const head = caption(el);
        if (head) out.push(head);
        return;
      }
      case "disp-formula":
        if (squash(inline(el))) out.push(squash(inline(el)));
        return;
      case "preformat": {
        // Scanned articles carry their OCR text here (preformat-type="pmc-ocr-text").
        const text = (el.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
        if (text) out.push(text);
        return;
      }
      default:
        for (const c of el.children) render(c, depth, out);
    }
  };

  const front: string[] = [];
  const title = doc.querySelector("article-meta article-title");
  if (title) front.push(`# ${squash(inline(title))}`);
  // One heading over all of the article's abstracts: PLOS essays have two, the summary and a one-sentence teaser
  // (`abstract-type="toc"`), and each used to print its own "## Abstract". A later abstract is set off by a heading
  // one level below, like a section of a structured abstract: its own title (PLOS Genetics' "Author Summary"), or
  // "Additional abstract" for one without a title. Without it, the teaser of PMC9857512 would read as the last
  // section ("Meaning") of the Key Points before it.
  const abstracts: string[] = [];
  for (const abstract of doc.querySelectorAll("article-meta abstract")) {
    const content: string[] = [];
    for (const c of abstract.children) render(c, 3, content);
    if (content.length === 0 && squash(inline(abstract))) content.push(squash(inline(abstract)));
    if (content.length === 0) continue;
    const heading = child(abstract, "title");
    if (abstracts.length > 0) abstracts.push(`### ${(heading && squash(inline(heading))) || "Additional abstract"}`);
    abstracts.push(...content);
  }
  if (abstracts.length > 0) front.push("## Abstract", ...abstracts);

  const body: string[] = [];
  const bodyEl = doc.querySelector("body");
  if (bodyEl) render(bodyEl, 2, body);
  if (body.join("\n\n").length < MIN_FULLTEXT_CHARS) return "";
  return [...front, ...body].filter(Boolean).join("\n\n");
}
