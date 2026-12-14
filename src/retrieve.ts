/**
 * The whole pipeline in one call: discover open-access candidates for every
 * citation, try each candidate in order, and — for those still without a PDF —
 * run the guarded recovery agent. This is the orchestration Sieve's PDF
 * retrieval tab does, minus its UI and storage.
 */
import { findOaPdfUrls, oaCandidatesFor, oaSearchable } from "./discover.js";
import { recoverStudy, type FetchOutcome, type RecoverBrain } from "./recover.js";
import { barePmid, bareDoi } from "./sources.js";
import type { Citation, Fetcher, PdfValidator, RecoveryStep } from "./types.js";

export interface RetrieveOptions {
  /** How to download a candidate URL: `directFetcher()` in Node, `proxyFetcher()` in a browser. */
  fetcher: Fetcher;
  /** Validate a download and return its page count (e.g. `pdfPageCount`). Default: %PDF magic only. */
  validate?: PdfValidator;
  /** Run the recovery agent for citations the first pass could not get. Default true. */
  recover?: boolean;
  /** A model to drive recovery (see `makeRecoverBrain`). Omit for the strict deterministic planner. */
  brain?: RecoverBrain | null;
  /** Downloads in flight at once. Default 3 — be polite to the hosts. */
  concurrency?: number;
  signal?: AbortSignal;
  /** Called as each citation settles. */
  onResult?: (result: RetrievalResult, progress: { done: number; total: number }) => void;
}

export interface RetrievalResult {
  id: string;
  ok: boolean;
  blob?: Blob;
  pages?: number;
  /** The URL the PDF came from. */
  origin?: string;
  /** Which stage got it. */
  via?: "discovery" | "recovery";
  /**
   * The PDF was reached through an identifier the citation did not supply (a DOI
   * adopted from a title search). Have a human confirm it is the right paper.
   */
  recovered: boolean;
  recoveredDoi?: string;
  /** Every URL tried in the discovery pass, and why each failed. */
  attempts: { url: string; ok: boolean; reason: string }[];
  /** The recovery agent's step-by-step trace, when it ran. */
  trace?: RecoveryStep[];
  /** One-line human summary. */
  reason: string;
}

/** The cheapest validity check: a real PDF says so in its first kilobyte. */
async function sniffPdf(blob: Blob): Promise<number> {
  const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  if (!new TextDecoder("latin1").decode(head).includes("%PDF-")) throw new Error("Not a PDF.");
  return 0; // page count unknown without a parser
}

const isAbort = (e: unknown) => e instanceof DOMException && e.name === "AbortError";

export async function retrievePdfs(citations: Citation[], opts: RetrieveOptions): Promise<RetrievalResult[]> {
  const { fetcher, signal } = opts;
  const validate = opts.validate ?? sniffPdf;
  const doRecover = opts.recover ?? true;
  const concurrency = Math.max(1, opts.concurrency ?? 3);

  const tryFetch = async (url: string): Promise<FetchOutcome> => {
    try {
      const blob = await fetcher(url, signal);
      const pages = await validate(blob);
      return { ok: true, blob, pages: pages || undefined, reason: "" };
    } catch (e) {
      if (signal?.aborted) throw e;
      return { ok: false, reason: e instanceof Error ? e.message : "download failed" };
    }
  };

  // Discovery is batched across all citations; a total failure here (OpenAlex
  // down) leaves every citation to recovery rather than aborting the run.
  let candidates = new Map<string, string[]>();
  let discoveryError = "";
  try {
    candidates = await findOaPdfUrls(oaSearchable(citations), signal);
  } catch (e) {
    if (signal?.aborted) throw e;
    discoveryError = e instanceof Error ? e.message : "discovery failed";
  }

  const results: RetrievalResult[] = new Array(citations.length);
  let done = 0;

  const one = async (cit: Citation): Promise<RetrievalResult> => {
    const attempts: RetrievalResult["attempts"] = [];
    for (const url of candidates.get(cit.id) ?? []) {
      if (signal?.aborted) break;
      const r = await tryFetch(url);
      attempts.push({ url, ok: r.ok, reason: r.reason });
      if (r.ok) {
        return { id: cit.id, ok: true, blob: r.blob, pages: r.pages, origin: url, via: "discovery", recovered: false, attempts, reason: "Found an open-access PDF." };
      }
    }
    const hasHandle = !!(cit.title?.trim() || bareDoi(cit.doi) || barePmid(cit.pmid));
    if (!doRecover || !hasHandle || signal?.aborted) {
      return {
        id: cit.id,
        ok: false,
        recovered: false,
        attempts,
        reason: !hasHandle
          ? "No title, DOI or PMID to search by."
          : attempts.length
            ? "Every open-access candidate failed to download."
            : discoveryError || "No known open-access copy.",
      };
    }
    // Recovery re-runs discovery for the citation's own identifiers; skip the
    // URLs this pass already tried so a failing host is not hit twice.
    const tried = new Set(attempts.map((a) => a.url));
    const rec = await recoverStudy(cit, {
      tryFetch,
      brain: opts.brain,
      signal,
      oaCandidates: async (doi, pmid, s) => (await oaCandidatesFor(doi, pmid, s)).filter((u) => !tried.has(u)),
    });
    return {
      id: cit.id,
      ok: rec.ok,
      blob: rec.blob,
      pages: rec.pages,
      origin: rec.origin,
      via: rec.ok ? "recovery" : undefined,
      recovered: rec.recovered,
      recoveredDoi: rec.recoveredDoi,
      attempts,
      trace: rec.trace,
      reason: rec.reason,
    };
  };

  let next = 0;
  const worker = async () => {
    while (next < citations.length) {
      if (signal?.aborted) return;
      const i = next++;
      try {
        results[i] = await one(citations[i]);
      } catch (e) {
        if (isAbort(e) || signal?.aborted) return;
        results[i] = { id: citations[i].id, ok: false, recovered: false, attempts: [], reason: e instanceof Error ? e.message : "failed" };
      }
      done++;
      opts.onResult?.(results[i], { done, total: citations.length });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, citations.length) }, worker));

  // Anything left unsettled was cut off by an abort.
  for (let i = 0; i < citations.length; i++) {
    results[i] ??= { id: citations[i].id, ok: false, recovered: false, attempts: [], reason: "Stopped." };
  }
  return results;
}
