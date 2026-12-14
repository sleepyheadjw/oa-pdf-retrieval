/**
 * The few shapes the package shares. Deliberately minimal: a host system maps
 * its own record type onto `Citation` and gets results back keyed by `id`.
 */

/** One study to find a PDF for. Every field but `id` is optional. */
export interface Citation {
  /** Your own stable key for the record; results come back under it. */
  id: string;
  title?: string;
  /** Author names, first author first, in either "Surname, Given" or "Given Surname" order. */
  authors?: string[];
  year?: number | null;
  /** Bare (10.x/y), prefixed (doi:) or URL (https://doi.org/) form are all accepted. */
  doi?: string;
  pmid?: string;
}

/**
 * Download one candidate URL and return the PDF. Throw on any failure — a
 * paywall, a landing page, a timeout. See `proxyFetcher` (browser, via your own
 * server route) and `directFetcher` from `oa-pdf-retrieval/server` (Node).
 */
export type Fetcher = (url: string, signal?: AbortSignal) => Promise<Blob>;

/**
 * Optional check of a downloaded file; return its page count, or throw if it is
 * not a readable PDF. `pdfPageCount` from `oa-pdf-retrieval/text` is the usual
 * choice. Without one, only the %PDF magic is checked.
 */
export type PdfValidator = (blob: Blob) => Promise<number>;

/** One step of the recovery agent's trace, for a human to audit. */
export interface RecoveryStep {
  /** 1-based step number. */
  n: number;
  /** The model's stated reason for this step, when a model drove it. */
  thought?: string;
  tool: "search_title" | "oa_candidates" | "fetch_pdf" | "stop";
  /** What the step acted on — a title, a DOI, a URL. */
  detail: string;
  /** Human-readable outcome of the step. */
  result: string;
  /** For a fetch attempt, whether it produced a real PDF. */
  ok?: boolean;
}
