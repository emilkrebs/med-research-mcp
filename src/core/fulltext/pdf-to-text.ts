/**
 * pdf.js's worker as a data URL, inlined by the .mcpb build (scripts/build-mcpb.mjs) only. A bundle
 * can't load the worker from its own file, nor the native @napi-rs/canvas that pdf-parse uses to
 * provide DOMMatrix, which pdf.js needs even to extract text.
 */
declare const __MED_RESEARCH_PDF_WORKER__: string | undefined;

/** The 2D subset of DOMMatrix that pdf.js's text extraction touches. */
function installDomMatrix(): void {
  if (typeof (globalThis as { DOMMatrix?: unknown }).DOMMatrix !== "undefined") return;
  class DOMMatrix {
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
    constructor(init?: number[]) {
      if (Array.isArray(init) && init.length === 6) [this.a, this.b, this.c, this.d, this.e, this.f] = init as [number, number, number, number, number, number];
    }
    multiplySelf(o: DOMMatrix): this {
      const { a, b, c, d, e, f } = this;
      [this.a, this.b, this.c, this.d] = [a * o.a + c * o.b, b * o.a + d * o.b, a * o.c + c * o.d, b * o.c + d * o.d];
      [this.e, this.f] = [a * o.e + c * o.f + e, b * o.e + d * o.f + f];
      return this;
    }
    preMultiplySelf(o: DOMMatrix): this {
      const product = new DOMMatrix([o.a, o.b, o.c, o.d, o.e, o.f]).multiplySelf(this);
      [this.a, this.b, this.c, this.d, this.e, this.f] = [product.a, product.b, product.c, product.d, product.e, product.f];
      return this;
    }
    translate(x = 0, y = 0): DOMMatrix {
      return new DOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]).multiplySelf(new DOMMatrix([1, 0, 0, 1, x, y]));
    }
    scale(x = 1, y = x): DOMMatrix {
      return new DOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]).multiplySelf(new DOMMatrix([x, 0, 0, y, 0, 0]));
    }
    invertSelf(): this {
      const { a, b, c, d, e, f } = this;
      const det = a * d - b * c;
      [this.a, this.b, this.c, this.d] = [d / det, -b / det, -c / det, a / det];
      [this.e, this.f] = [(c * f - d * e) / det, (b * e - a * f) / det];
      return this;
    }
  }
  (globalThis as { DOMMatrix?: unknown }).DOMMatrix = DOMMatrix;
}

/** Extract plain text from PDF bytes. Exported for the benchmark's web baseline, like `defaultHtmlToMarkdown`. */
export async function defaultPdfToText(bytes: Uint8Array): Promise<string> {
  const bundledWorker = typeof __MED_RESEARCH_PDF_WORKER__ !== "undefined" ? __MED_RESEARCH_PDF_WORKER__ : undefined;
  if (bundledWorker) installDomMatrix();
  const { PDFParse } = await import("pdf-parse");
  if (bundledWorker) PDFParse.setWorker(bundledWorker);
  const parser = new PDFParse({ data: bytes });
  const result = await parser.getText();
  await parser.destroy();
  return (result.text ?? "").trim();
}
