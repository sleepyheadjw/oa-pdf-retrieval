/**
 * The open-access recovery agent: a bounded loop that looks for a free full-text
 * PDF for one study the deterministic auto-fetch could not get.
 *
 * Its whole reason to exist is to reach copies auto-fetch cannot: a study whose
 * record has no usable DOI, or whose known DOI has no open-access copy. It does
 * that by searching for the paper by title and, when it can confidently identify
 * the same work, discovering and downloading that work's open-access PDF instead.
 *
 * That power — adopting an identifier a human did not supply — is also the whole
 * risk: adopt the wrong one and it pours another paper's full text into the
 * extraction sheet. Every guardrail here is against that single failure:
 *
 *   - It can only ever DOWNLOAD a URL a prior discovery step surfaced; it cannot
 *     fetch a URL a model invented, so the downloader only ever sees
 *     open-access candidates, never a model's guess.
 *   - It can only DISCOVER candidates for the record's own identifiers or for a
 *     work returned by an actual title search whose title is at least loosely the
 *     same paper — never a bare identifier a model typed out.
 *   - When it succeeds via an identifier the record did not supply, the result is
 *     flagged `recovered` and carries the full trace, so a reviewer confirms it
 *     is the right paper (the download itself is never treated as proof).
 *
 * The model is optional. With a key it judges which search hit is the same paper
 * and sequences the retries; without one, a strict deterministic planner drives
 * the same loop and only ever adopts a near-exact title match. Either way the
 * guardrails above hold — they live in the executor, below the planner.
 */
import type { RecoveryStep } from "./types.js";
import {
  bareDoi,
  barePmid,
  crossrefSearchByTitle,
  strictDoiMatch,
  titleJaccard,
  type CrossrefHit,
} from "./sources.js";
import { oaCandidatesFor } from "./discover.js";

/** Enough to identify a paper and search for it — a slice of Reference. */
export interface RecoverCitation {
  title: string;
  authors: string[];
  year: number | null;
  doi: string;
  pmid: string;
}

/** The outcome of one download attempt, from the caller's fetch-and-validate. */
export interface FetchOutcome {
  ok: boolean;
  blob?: Blob;
  pages?: number;
  /** Why it failed, for the trace. Ignored when ok. */
  reason: string;
}

/** One decision — from the model, or the deterministic planner. Flat by design. */
export interface BrainAction {
  thought: string;
  action: "search_title" | "oa_candidates" | "fetch_pdf" | "stop";
  /** For oa_candidates. */
  doi: string;
  pmid: string;
  /** For oa_candidates: 1-based index into the last search's hits; 0 = none. */
  pick: number;
  /** For fetch_pdf: a URL a prior oa_candidates step surfaced. */
  url: string;
}

export type RecoverBrain = (scratchpad: string) => Promise<BrainAction | null>;

export interface RecoverDeps {
  /** Download and validate one candidate URL. The only side-effecting dependency. */
  tryFetch: (url: string) => Promise<FetchOutcome>;
  /** The model in the loop. Omit for deterministic-only recovery. */
  brain?: RecoverBrain | null;
  /** Overridable for tests; defaults to the real Crossref / OA clients. */
  searchTitle?: (title: string, signal?: AbortSignal) => Promise<CrossrefHit[]>;
  oaCandidates?: (doi: string, pmid: string, signal?: AbortSignal) => Promise<string[]>;
  signal?: AbortSignal;
}

export interface RecoverResult {
  ok: boolean;
  blob?: Blob;
  /** Page count of a recovered PDF, from the download's own validation. */
  pages?: number;
  /** The URL a recovered PDF came from. */
  origin?: string;
  /** The fetched copy was reached via an identifier the record did not supply. */
  recovered: boolean;
  /** The DOI the agent adopted, when it recovered one. */
  recoveredDoi?: string;
  trace: RecoveryStep[];
  reason: string;
}

/** Model-driven decisions per study. The deterministic planner is uncapped by
 *  this — it terminates on its own state machine — but gets its own step cap. */
export const AGENT_BUDGET = 6;
const DET_CAP = 12;

/* --------------------------------------------------- prompt + action schema */

export const RECOVER_SYSTEM = `You help a systematic reviewer find a free, open-access copy of ONE specific research paper's full-text PDF. You are given the paper's citation and a history of what has been tried. Choose the single best next action.

Tools:
- search_title: search Crossref for works matching the paper's title, to recover its DOI when the citation has none or the known DOI has no open-access copy. Returns a numbered list of candidate works.
- oa_candidates: list candidate open-access PDF URLs for an identifier. Give "doi" and/or "pmid", OR set "pick" to the number of a work from the most recent search_title result.
- fetch_pdf: download one candidate URL and check it is really a PDF. Give "url" — it MUST be a URL a previous oa_candidates step returned. You cannot fetch arbitrary URLs.
- stop: give up when no open-access copy can be found.

Rules:
- Open access only. Never try to get around a paywall, a login, or a CAPTCHA. A paywalled or login link simply fails to fetch — move on, do not retry it.
- Before adopting a work from a title search, be sure it is THE SAME paper: title, first author and year must match the citation. A near-miss is a different paper. When unsure, stop — fetching the wrong paper corrupts the reviewer's data, which is far worse than leaving it for them to find by hand.
- Try the record's own identifiers before searching by title.
- Do not repeat an action that already failed.`;

/** Appended for providers that only honour "reply in JSON", not a schema. */
export function jsonInstructionRecover(): string {
  return `

Reply with a single JSON object and nothing else — no prose, no code fence:
{"thought": "<one sentence: why this action>", "action": "search_title" | "oa_candidates" | "fetch_pdf" | "stop", "doi": "<for oa_candidates, else empty>", "pmid": "<for oa_candidates, else empty>", "pick": <for oa_candidates, the 1-based number from the last search, else 0>, "url": "<for fetch_pdf, a URL a previous oa_candidates returned, else empty>"}`;
}

/** Flat and fully-required, like the extraction schema, so every provider's
 *  strict mode accepts it; unused fields carry empty/zero defaults. */
export const ACTION_SCHEMA = {
  type: "object",
  properties: {
    thought: { type: "string" },
    action: { type: "string", enum: ["search_title", "oa_candidates", "fetch_pdf", "stop"] },
    doi: { type: "string" },
    pmid: { type: "string" },
    pick: { type: "number" },
    url: { type: "string" },
  },
  required: ["thought", "action", "doi", "pmid", "pick", "url"],
  additionalProperties: false,
} as const;

/** Coerce whatever the model returned into a BrainAction; default to giving up. */
export function normalizeAction(raw: unknown): BrainAction {
  const o = (raw ?? {}) as Record<string, unknown>;
  const action =
    o.action === "search_title" || o.action === "oa_candidates" || o.action === "fetch_pdf"
      ? o.action
      : "stop";
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const pickNum = Number(o.pick);
  return {
    thought: str(o.thought),
    action,
    doi: str(o.doi),
    pmid: str(o.pmid),
    pick: Number.isFinite(pickNum) && pickNum > 0 ? Math.floor(pickNum) : 0,
    url: str(o.url),
  };
}

/* -------------------------------------------------------------- the loop */

const looksLikeDoi = (s: string): boolean => /^10\.\d{4,9}\/\S+$/.test(bareDoi(s));

/** Loosely the same paper — a floor beneath a model's title judgment. */
const TITLE_FLOOR = 0.5;

interface State {
  searched: boolean;
  hits: CrossrefHit[];
  strictDoi: string | null;
  discovered: Set<string>; // identifier keys already run through oa_candidates
  untried: string[]; // surfaced URLs not yet fetched
  brainOff: boolean; // the model failed; drive deterministically from here
}

/**
 * Recover one study's open-access PDF, or return why it could not be found.
 * Never throws for an ordinary failure — a dead source, a paywall, a wrong
 * guess all resolve to `ok:false` with a trace; it only rejects if aborted.
 */
export async function recoverStudy(input: Partial<RecoverCitation>, deps: RecoverDeps): Promise<RecoverResult> {
  const cite: RecoverCitation = {
    title: input.title ?? "",
    authors: input.authors ?? [],
    year: input.year ?? null,
    doi: input.doi ?? "",
    pmid: input.pmid ?? "",
  };
  const searchTitle = deps.searchTitle ?? crossrefSearchByTitle;
  const oaCandidates = deps.oaCandidates ?? oaCandidatesFor;
  const signal = deps.signal;
  const recDoi = bareDoi(cite.doi);
  const recPmid = barePmid(cite.pmid);

  const trace: RecoveryStep[] = [];
  // Provenance of every surfaced candidate URL: which identifier produced it,
  // and whether that identifier came from the record (safe) or was recovered.
  const source = new Map<string, { id: string; fromRecord: boolean }>();
  const state: State = {
    searched: false,
    hits: [],
    strictDoi: null,
    discovered: new Set(),
    untried: [],
    brainOff: !deps.brain,
  };

  const push = (step: Omit<RecoveryStep, "n">) => trace.push({ n: trace.length + 1, ...step });
  const aborted = () => signal?.aborted ?? false;

  const cap = deps.brain ? AGENT_BUDGET : DET_CAP;
  for (let i = 0; i < cap; i++) {
    if (aborted()) break;
    const action = await decide(cite, state, deps, trace);
    if (aborted()) break;

    if (action.action === "stop") {
      push({ tool: "stop", detail: "", result: action.thought || "No open-access copy found.", thought: action.thought });
      return fail(trace, action.thought || "No open-access copy found.");
    }

    if (action.action === "search_title") {
      if (!cite.title.trim()) {
        push({ tool: "search_title", detail: "", result: "no title to search on", thought: action.thought });
        continue;
      }
      const hits = await searchTitle(cite.title, signal);
      state.searched = true;
      state.hits = hits;
      state.strictDoi = strictDoiMatch({ title: cite.title, authors: cite.authors, year: cite.year }, hits);
      push({
        tool: "search_title",
        detail: cite.title,
        result: hits.length ? `${hits.length} candidate works:\n${renderHits(hits)}` : "no candidate works found",
        thought: action.thought,
      });
      continue;
    }

    if (action.action === "oa_candidates") {
      const target = resolveTarget(action, state, recDoi, recPmid, cite.title);
      if (!target.ok) {
        push({ tool: "oa_candidates", detail: target.detail, result: target.reason, thought: action.thought });
        continue;
      }
      const key = target.doi ? `doi:${target.doi}` : `pmid:${target.pmid}`;
      if (state.discovered.has(key)) {
        push({ tool: "oa_candidates", detail: key, result: "already discovered — skipping", thought: action.thought });
        continue;
      }
      state.discovered.add(key);
      // Discovery reaches keyless sources that rate-limit (OpenAlex 429/503), so
      // a throw here is an ordinary transient — swallow it (as search_title does)
      // and record a failed step, rather than letting one study's hiccup abort
      // the whole batch. An abort still propagates.
      let urls: string[];
      try {
        urls = await oaCandidates(target.doi, target.pmid, signal);
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") throw e;
        if (aborted()) throw e;
        push({
          tool: "oa_candidates",
          detail: target.doi || target.pmid,
          result: `could not reach an open-access source (${e instanceof Error ? e.message : "error"})`,
          thought: action.thought,
        });
        continue;
      }
      let added = 0;
      for (const u of urls) {
        if (source.has(u)) continue;
        source.set(u, { id: target.doi || target.pmid, fromRecord: target.fromRecord });
        state.untried.push(u);
        added++;
      }
      push({
        tool: "oa_candidates",
        detail: target.doi || target.pmid,
        result: urls.length ? `${urls.length} candidate PDF URL(s)${added < urls.length ? " (some already known)" : ""}` : "no open-access candidates for this identifier",
        thought: action.thought,
      });
      continue;
    }

    // fetch_pdf
    const url = action.url.trim();
    state.untried = state.untried.filter((u) => u !== url);
    const src = source.get(url);
    if (!src) {
      push({ tool: "fetch_pdf", detail: url || "(none)", result: "refused — not a discovered open-access candidate", ok: false, thought: action.thought });
      continue;
    }
    const res = await deps.tryFetch(url);
    push({
      tool: "fetch_pdf",
      detail: url,
      result: res.ok ? `downloaded a ${res.pages ?? "?"}-page PDF` : res.reason || "download failed",
      ok: res.ok,
      thought: action.thought,
    });
    if (res.ok && res.blob) {
      const recovered = !src.fromRecord;
      return {
        ok: true,
        blob: res.blob,
        pages: res.pages,
        origin: url,
        recovered,
        recoveredDoi: recovered && looksLikeDoi(src.id) ? src.id : undefined,
        trace,
        reason: recovered
          ? `Recovered an open-access PDF via ${looksLikeDoi(src.id) ? `DOI ${src.id}` : "a title search"} — confirm it is the right paper.`
          : "Found an open-access PDF.",
      };
    }
  }

  if (aborted()) return fail(trace, "Stopped.");
  return fail(trace, "Reached the step limit without an open-access PDF.");
}

function fail(trace: RecoveryStep[], reason: string): RecoverResult {
  return { ok: false, recovered: false, trace, reason };
}

/* ------------------------------------------------------------- planning */

/** Ask the model; on any model failure, fall back to the deterministic planner. */
async function decide(
  cite: RecoverCitation,
  state: State,
  deps: RecoverDeps,
  trace: RecoveryStep[],
): Promise<BrainAction> {
  if (deps.brain && !state.brainOff) {
    try {
      const a = await deps.brain(renderScratchpad(cite, state, trace));
      if (a) return a;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      state.brainOff = true;
      trace.push({
        n: trace.length + 1,
        tool: "stop",
        detail: "",
        result: `the model could not be reached (${e instanceof Error ? e.message : "unknown error"}) — continuing without it`,
      });
    }
  }
  return planNext(cite, state);
}

/**
 * The deterministic policy: try the record's own identifiers, then recover a DOI
 * by title only on a strict (near-exact) match, and try each candidate once.
 * Monotonic — every branch either consumes an untried URL or advances a flag —
 * so it always terminates at `stop`.
 */
function planNext(cite: RecoverCitation, state: State): BrainAction {
  const base: BrainAction = { thought: "", action: "stop", doi: "", pmid: "", pick: 0, url: "" };
  if (state.untried.length) {
    return { ...base, action: "fetch_pdf", url: state.untried[0], thought: "try the next open-access candidate" };
  }
  const recDoi = bareDoi(cite.doi);
  const recPmid = barePmid(cite.pmid);
  const recKey = recDoi ? `doi:${recDoi}` : recPmid ? `pmid:${recPmid}` : "";
  if (recKey && !state.discovered.has(recKey)) {
    return { ...base, action: "oa_candidates", doi: cite.doi, pmid: cite.pmid, thought: "look for the record's own open-access copy" };
  }
  if (!state.searched && cite.title.trim()) {
    return { ...base, action: "search_title", thought: "no copy from the record's identifiers — search by title" };
  }
  if (state.strictDoi && !state.discovered.has(`doi:${state.strictDoi}`)) {
    return { ...base, action: "oa_candidates", doi: state.strictDoi, thought: "a title search matched this paper exactly — try its copy" };
  }
  return { ...base, action: "stop", thought: "no confident open-access copy could be found" };
}

/* ---------------------------------------------------- target resolution */

/**
 * Turn an oa_candidates action into the one identifier it is allowed to discover.
 * The gate that keeps a model from adopting a paper it never saw: the only DOIs
 * accepted are the record's own, or one from the most recent title search whose
 * title is at least loosely the same paper. A bare DOI the model typed out —
 * not the record's, not in the results — is refused.
 */
type Target =
  | { ok: true; doi: string; pmid: string; fromRecord: boolean }
  | { ok: false; detail: string; reason: string };

function resolveTarget(
  action: BrainAction,
  state: State,
  recDoi: string,
  recPmid: string,
  citeTitle: string,
): Target {
  // A pick indexes the last search results.
  if (action.pick > 0) {
    const hit = state.hits[action.pick - 1];
    if (!hit) return { ok: false, detail: `#${action.pick}`, reason: "no such result to pick" };
    return gateHit(hit, citeTitle, recDoi);
  }
  const doi = bareDoi(action.doi);
  const pmid = barePmid(action.pmid);

  if (doi) {
    if (doi === recDoi) return { ok: true, doi, pmid: pmid === recPmid ? recPmid : "", fromRecord: true };
    const hit = state.hits.find((h) => bareDoi(h.doi) === doi);
    if (hit) return gateHit(hit, citeTitle, recDoi);
    return { ok: false, detail: doi, reason: "refused — a DOI must be the record's own or one from a title search, not one typed out" };
  }
  if (pmid) {
    if (pmid === recPmid) return { ok: true, doi: "", pmid, fromRecord: true };
    return { ok: false, detail: pmid, reason: "refused — recovery does not adopt an unverified PMID" };
  }
  // Nothing specified: fall back to the record's own identifiers.
  if (recDoi || recPmid) return { ok: true, doi: recDoi, pmid: recPmid, fromRecord: true };
  return { ok: false, detail: "", reason: "no identifier to look up" };
}

/** Accept a search hit only if it has a DOI and its title is at least loosely
 *  the citation's — a cheap floor beneath the model's own same-paper judgment.
 *  A hit that turns out to be the record's OWN DOI is not a recovery: it is
 *  flagged fromRecord so it is never mislabelled "AI-recovered". */
function gateHit(hit: CrossrefHit, citeTitle: string, recDoi: string): Target {
  const doi = bareDoi(hit.doi);
  if (!doi) return { ok: false, detail: hit.title, reason: "that result has no DOI" };
  if (titleJaccard(citeTitle, hit.title) < TITLE_FLOOR) {
    return { ok: false, detail: hit.title, reason: "refused — that result's title does not match this paper" };
  }
  return { ok: true, doi, pmid: "", fromRecord: doi === recDoi };
}

/* ------------------------------------------------------- scratchpad text */

function renderHits(hits: CrossrefHit[]): string {
  return hits
    .slice(0, 5)
    .map((h, i) => `  ${i + 1}. ${h.title} — ${h.firstAuthor || "?"}, ${h.year ?? "?"} — DOI ${h.doi}`)
    .join("\n");
}

/** The user turn each step: the citation, the history, and the standing hits. */
function renderScratchpad(cite: RecoverCitation, state: State, trace: RecoveryStep[]): string {
  const cit = [
    "Citation:",
    `  Title: ${cite.title || "(none)"}`,
    `  Authors: ${cite.authors.slice(0, 5).join("; ") || "(none)"}`,
    `  Year: ${cite.year ?? "(none)"}`,
    `  DOI: ${bareDoi(cite.doi) || "(none)"}`,
    `  PMID: ${barePmid(cite.pmid) || "(none)"}`,
  ].join("\n");
  const history = trace.length
    ? "History:\n" + trace.map((s) => `  ${s.n}. ${s.tool}(${s.detail}) → ${s.result}`).join("\n")
    : "History: nothing tried yet.";
  const results = state.hits.length
    ? `\nMost recent title search (use "pick" with the number, or copy a DOI):\n${renderHits(state.hits)}`
    : "";
  return `${cit}\n\n${history}${results}\n\nDecide the next action as JSON.`;
}

/** How many studies × steps a run may cost, for the opt-in prompt. */
export function recoverBudget(studies: number, hasBrain: boolean): { calls: number } {
  return { calls: studies * (hasBrain ? AGENT_BUDGET : DET_CAP) };
}
