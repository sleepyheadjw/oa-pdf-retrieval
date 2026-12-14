/**
 * oa-pdf-retrieval — find, download and read open-access full-text PDFs.
 *
 *   "oa-pdf-retrieval"         discovery, recovery agent, orchestration, browser fetcher
 *                              (no dependencies; browser or Node)
 *   "oa-pdf-retrieval/server"  the guarded downloader and proxy handler (Node 20+)
 *   "oa-pdf-retrieval/text"    PDF → clean reading-order text (needs pdfjs-dist)
 */
export type { Citation, Fetcher, PdfValidator, RecoveryStep } from "./types.js";

export { retrievePdfs, type RetrieveOptions, type RetrievalResult } from "./retrieve.js";
export { findOaPdfUrls, oaCandidatesFor, oaSearchable } from "./discover.js";
export {
  recoverStudy,
  recoverBudget,
  normalizeAction,
  AGENT_BUDGET,
  RECOVER_SYSTEM,
  ACTION_SCHEMA,
  jsonInstructionRecover,
  type RecoverCitation,
  type RecoverDeps,
  type RecoverResult,
  type RecoverBrain,
  type BrainAction,
  type FetchOutcome,
} from "./recover.js";
export { makeRecoverBrain, type Complete, type CompletionRequest } from "./brain.js";
export { proxyFetcher, type ProxyFetcherOptions } from "./client.js";
export {
  bareDoi,
  barePmid,
  crossrefPdfLinks,
  crossrefSearchByTitle,
  semanticScholarOa,
  normTitle,
  titleJaccard,
  surname,
  strictDoiMatch,
  type CrossrefHit,
  type TitleRef,
} from "./sources.js";
