/**
 * Opening PDFs with pdf.js (an optional peer dependency, loaded lazily so the
 * core package never pulls it in).
 *
 * In Node the legacy build runs in-process with no worker. In a browser, pdf.js
 * needs its worker script served from your own origin: copy
 * `pdfjs-dist/build/pdf.worker.min.mjs` into your static folder (the version
 * must match the library's) and call `configurePdfjs({ workerSrc })` once.
 */
import type * as PdfjsNS from "pdfjs-dist";

type Pdfjs = typeof PdfjsNS;

let workerSrc = "/pdfjs/pdf.worker.min.mjs";
let loaded: Promise<Pdfjs> | null = null;

const isNode = typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined";

/** Browser only: where pdf.js's worker script is served. Call before first use. */
export function configurePdfjs(opts: { workerSrc: string }): void {
  workerSrc = opts.workerSrc;
  loaded = null;
}

async function loadPdfjs(): Promise<Pdfjs> {
  loaded ??= (async () => {
    if (isNode) {
      return (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as Pdfjs;
    }
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
    return pdfjs;
  })();
  return loaded;
}

/**
 * Open a PDF, hand the document to `fn`, and always tear the parser down —
 * pdf.js holds the whole document in memory until destroyed.
 */
export async function withPdf<T>(
  blob: Blob,
  fn: (doc: PdfjsNS.PDFDocumentProxy) => Promise<T>,
): Promise<T> {
  const pdfjs = await loadPdfjs();
  // A fresh Uint8Array each call — pdf.js may take ownership of the buffer.
  const data = new Uint8Array(await blob.arrayBuffer());
  const task = pdfjs.getDocument({ data, useWorkerFetch: false });
  try {
    return await fn(await task.promise);
  } finally {
    await task.destroy();
  }
}

/**
 * Page count — and, because pdf.js rejects anything that is not a readable PDF,
 * a validity check: throws for a non-PDF or an encrypted one. Pass it as
 * `validate` to `retrievePdfs` to reject broken downloads.
 */
export async function pdfPageCount(blob: Blob): Promise<number> {
  return withPdf(blob, async (doc) => doc.numPages);
}
