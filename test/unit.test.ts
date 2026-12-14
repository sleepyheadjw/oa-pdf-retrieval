// Offline unit checks: the title-match gate, the recovery agent's guardrails
// (ported verbatim from Sieve's extract-check), plus the package's own seams —
// the proxy handler's auth and SSRF refusals, the LLM reply parser, and the
// orchestrator's bookkeeping. No network.
//
//   npm test
import {
  normTitle,
  titleJaccard,
  surname,
  strictDoiMatch,
  recoverStudy,
  AGENT_BUDGET,
  makeRecoverBrain,
  retrievePdfs,
  type CrossrefHit,
  type RecoverCitation,
  type RecoverBrain,
  type BrainAction,
  type FetchOutcome,
} from "../src/index.ts";
import { createOaFetchHandler } from "../src/server.ts";

let failed = 0;
const ok = (c: boolean, m: string) => {
  console.log((c ? "ok  " : "FAIL") + " - " + m);
  if (!c) failed++;
};

// Title-match gating (Stage 6a): the guard against adopting the wrong paper's
// DOI, which would fetch another study's full text into the extraction sheet.
ok(normTitle("Café: A Study! (2019)") === "cafe a study 2019", "title: normalises accents, case and punctuation");
ok(titleJaccard("PRISMA statement", "PRISMA statement") === 1, "title: identical titles score 1");
const prismaReal = "Preferred Reporting Items for Systematic Reviews and Meta-Analyses: The PRISMA Statement";
const prismaFig = "Figure 1: Preferred reporting items for systematic reviews and meta-analyses";
ok(titleJaccard(prismaReal, prismaFig) < 0.75, "title: a figure component scores well below its parent paper");
ok(surname("Moher, David") === "moher" && surname("David Moher") === "moher", "title: surname handles both name orders");

const refOf = (title: string, year: number | null, author: string) => ({
  
  title,
  year,
  authors: author ? [author] : [],
});
const hit = (title: string, year: number | null, firstAuthor: string, doi = "10.1/x"): CrossrefHit => ({
  doi,
  title,
  firstAuthor,
  year,
  type: "journal-article",
});

// Exact title + agreeing year and author → adopt.
ok(
  strictDoiMatch(refOf(prismaReal, 2009, "Moher, David"), [hit(prismaReal, 2009, "Moher", "10.1371/journal.pmed.1000097")]) ===
    "10.1371/journal.pmed.1000097",
  "title: exact title with matching year and author is adopted",
);
// Exact title but the author is someone else → refuse.
ok(
  strictDoiMatch(refOf(prismaReal, 2009, "Moher, David"), [hit(prismaReal, 2009, "Higgins")]) === null,
  "title: exact title with a mismatched author is refused",
);
// Exact title but the year is years off → refuse.
ok(
  strictDoiMatch(refOf(prismaReal, 2009, "Moher, David"), [hit(prismaReal, 2015, "Moher")]) === null,
  "title: exact title with a distant year is refused",
);
// A near (≥0.9) but not exact title, corroborated by year and author → adopt.
const nearRef = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
const nearHit = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda";
ok(
  strictDoiMatch(refOf(nearRef, 2020, "Smith"), [hit(nearHit, 2020, "Smith", "10.9/near")]) === "10.9/near",
  "title: a near match with matching year and author is adopted",
);
// The same near match without a year or author to corroborate → refuse.
ok(
  strictDoiMatch(refOf(nearRef, null, ""), [hit(nearHit, null, "")]) === null,
  "title: a near-but-not-exact match with nothing to corroborate is refused",
);
// A record's real title against only a figure component of it → refuse.
ok(
  strictDoiMatch(refOf(prismaReal, 2009, "Moher"), [hit(prismaFig, 2009, "Moher")]) === null,
  "title: a figure component is never adopted for its parent paper",
);

// Recovery agent (Stage 6b): the bounded loop and its wrong-paper guardrails.
const cite = (over: Partial<RecoverCitation>): RecoverCitation => ({
  title: "",
  authors: [],
  year: null,
  doi: "",
  pmid: "",
  ...over,
});
const hitOf = (over: Partial<CrossrefHit>): CrossrefHit => ({
  doi: "10.1/x",
  title: "",
  firstAuthor: "",
  year: null,
  type: "journal-article",
  ...over,
});
const okFetch = (urls: string[]) => {
  const set = new Set(urls);
  let calls = 0;
  const fn = async (url: string): Promise<FetchOutcome> => {
    calls++;
    return set.has(url)
      ? { ok: true, blob: new Blob(["%PDF-1.5"]), pages: 5, reason: "" }
      : { ok: false, reason: "web page, not a PDF" };
  };
  return { fn, calls: () => calls };
};
const candFrom = (map: Record<string, string[]>) => {
  let calls = 0;
  const fn = async (doi: string, pmid: string): Promise<string[]> => {
    calls++;
    return map[doi] ?? map[pmid] ?? [];
  };
  return { fn, calls: () => calls };
};
const scripted = (actions: Partial<BrainAction>[]): RecoverBrain => {
  let i = 0;
  return async () => {
    const a = actions[i++];
    const base: BrainAction = { thought: "", action: "stop", doi: "", pmid: "", pick: 0, url: "" };
    return a ? { ...base, ...a } : base;
  };
};

// A: no identifier, a strict title match recovers a DOI, its copy downloads.
{
  const f = okFetch(["http://x/paper.pdf"]);
  const c = candFrom({ "10.1371/found": ["http://x/paper.pdf"] });
  const r = await recoverStudy(
    cite({ title: "Aspirin for stroke prevention in adults", authors: ["Smith"], year: 2018 }),
    {
      tryFetch: f.fn,
      oaCandidates: c.fn,
      searchTitle: async () => [hitOf({ doi: "10.1371/found", title: "Aspirin for stroke prevention in adults", firstAuthor: "Smith", year: 2018 })],
    },
  );
  ok(r.ok && r.recovered && r.recoveredDoi === "10.1371/found" && r.origin === "http://x/paper.pdf", "recover: a strict title match recovers a DOI and downloads its open-access copy");
}

// B: the record's own DOI has a copy — a plain fetch, not flagged recovered.
{
  const f = okFetch(["http://x/rec.pdf"]);
  const c = candFrom({ "10.1/rec": ["http://x/rec.pdf"] });
  const r = await recoverStudy(cite({ title: "Whatever", doi: "10.1/rec" }), {
    tryFetch: f.fn,
    oaCandidates: c.fn,
    searchTitle: async () => [],
  });
  ok(r.ok && !r.recovered && !r.recoveredDoi, "recover: the record's own copy is a plain fetch, never flagged recovered");
}

// C: the model may only download a URL a discovery step surfaced.
{
  const f = okFetch(["http://evil/x.pdf"]);
  const r = await recoverStudy(cite({ title: "T", doi: "10.1/rec" }), {
    tryFetch: f.fn,
    oaCandidates: candFrom({}).fn,
    searchTitle: async () => [],
    brain: scripted([{ action: "fetch_pdf", url: "http://evil/x.pdf" }, { action: "stop" }]),
  });
  ok(!r.ok && f.calls() === 0 && r.trace.some((s) => s.tool === "fetch_pdf" && s.ok === false && /not a discovered/.test(s.result)), "recover: a URL no discovery surfaced is refused, never fetched");
}

// D: the model may not adopt a bare DOI it typed that no search returned.
{
  const c = candFrom({ "10.99/made-up": ["http://x/made.pdf"] });
  const r = await recoverStudy(cite({ title: "T" }), {
    tryFetch: okFetch(["http://x/made.pdf"]).fn,
    oaCandidates: c.fn,
    searchTitle: async () => [],
    brain: scripted([{ action: "oa_candidates", doi: "10.99/made-up" }, { action: "stop" }]),
  });
  ok(!r.ok && c.calls() === 0 && r.trace.some((s) => /refused/.test(s.result)), "recover: a bare DOI the model typed (not the record's, not from a search) is refused");
}

// E: a picked search hit whose title does not match is refused.
{
  const c = candFrom({ "10.1/frogs": ["http://x/frogs.pdf"] });
  const r = await recoverStudy(cite({ title: "Aspirin for stroke prevention in adults" }), {
    tryFetch: okFetch(["http://x/frogs.pdf"]).fn,
    oaCandidates: c.fn,
    searchTitle: async () => [hitOf({ doi: "10.1/frogs", title: "The mating calls of tropical tree frogs" })],
    brain: scripted([{ action: "search_title" }, { action: "oa_candidates", pick: 1 }, { action: "stop" }]),
  });
  ok(!r.ok && c.calls() === 0 && r.trace.some((s) => /title does not match/.test(s.result)), "recover: a picked hit whose title does not match the paper is refused");
}

// F: no identifier and no confident title match → stop, nothing fetched.
{
  const f = okFetch(["http://x/any.pdf"]);
  const r = await recoverStudy(cite({ title: "Some specific paper title" }), {
    tryFetch: f.fn,
    oaCandidates: candFrom({ "10.1/other": ["http://x/any.pdf"] }).fn,
    searchTitle: async () => [hitOf({ doi: "10.1/other", title: "A completely different unrelated paper about volcanoes", year: 2001 })],
  });
  ok(!r.ok && f.calls() === 0, "recover: no confident match leaves the study for a human, fetching nothing");
}

// G: the model drives search → pick → discover → fetch, flagged recovered.
{
  const f = okFetch(["http://x/agent.pdf"]);
  const c = candFrom({ "10.1016/agent": ["http://x/agent.pdf"] });
  const r = await recoverStudy(cite({ title: "Beta blockers in heart failure trials" }), {
    tryFetch: f.fn,
    oaCandidates: c.fn,
    searchTitle: async () => [hitOf({ doi: "10.1016/agent", title: "Beta blockers in heart failure trials", firstAuthor: "Lee", year: 2016 })],
    brain: scripted([{ action: "search_title" }, { action: "oa_candidates", pick: 1 }, { action: "fetch_pdf", url: "http://x/agent.pdf" }]),
  });
  ok(r.ok && r.recovered && r.recoveredDoi === "10.1016/agent", "recover: the model drives search→pick→discover→fetch and the result is flagged recovered");
}

// H: a broken model falls back to the deterministic planner and still succeeds.
{
  const f = okFetch(["http://x/rec.pdf"]);
  const r = await recoverStudy(cite({ title: "T", doi: "10.1/rec" }), {
    tryFetch: f.fn,
    oaCandidates: candFrom({ "10.1/rec": ["http://x/rec.pdf"] }).fn,
    searchTitle: async () => [],
    brain: async () => {
      throw new Error("the API key was rejected");
    },
  });
  ok(r.ok && r.trace.some((s) => /could not be reached/.test(s.result)), "recover: a failed model falls back to deterministic recovery and notes it in the trace");
}

// I: an endlessly-searching model is bounded by the step budget.
{
  const r = await recoverStudy(cite({ title: "Never findable" }), {
    tryFetch: okFetch([]).fn,
    oaCandidates: candFrom({}).fn,
    searchTitle: async () => [],
    brain: scripted(Array.from({ length: 20 }, () => ({ action: "search_title" as const }))),
  });
  ok(!r.ok && r.trace.length === AGENT_BUDGET, `recover: a model that never stops is capped at the step budget (${AGENT_BUDGET})`);
}

// J: an aborted signal stops the loop before any work.
{
  const ac = new AbortController();
  ac.abort();
  const f = okFetch(["http://x/any.pdf"]);
  const r = await recoverStudy(cite({ title: "T", doi: "10.1/rec" }), {
    tryFetch: f.fn,
    oaCandidates: candFrom({ "10.1/rec": ["http://x/any.pdf"] }).fn,
    searchTitle: async () => [],
    signal: ac.signal,
  });
  ok(!r.ok && f.calls() === 0 && r.trace.length === 0, "recover: an aborted run does no work");
}

// K: a discovery source that throws (e.g. OpenAlex 503) is caught — the run
// records the failure and continues, never crashing the whole batch. (Review 6b/1)
{
  const throwCand = async (): Promise<string[]> => {
    throw new Error("OpenAlex answered 503.");
  };
  const r = await recoverStudy(cite({ title: "A stubborn study", doi: "10.1371/rec" }), {
    tryFetch: okFetch([]).fn,
    oaCandidates: throwCand,
    searchTitle: async () => [],
  });
  ok(
    !r.ok && r.trace.some((s) => s.tool === "oa_candidates" && /could not reach/.test(s.result)),
    "recover: a discovery source that throws is caught, recorded, and does not crash the run",
  );
}

// L: the model picking the record's OWN paper by title is not mislabelled as
// AI-recovered — fromRecord must win even on the pick path. (Review 6b/5)
{
  const f = okFetch(["http://x/own.pdf"]);
  const c = candFrom({ "10.1371/own": ["http://x/own.pdf"] });
  const r = await recoverStudy(cite({ title: "A shared title paper", doi: "10.1371/own" }), {
    tryFetch: f.fn,
    oaCandidates: c.fn,
    searchTitle: async () => [hitOf({ doi: "10.1371/own", title: "A shared title paper" })],
    brain: scripted([{ action: "search_title" }, { action: "oa_candidates", pick: 1 }, { action: "fetch_pdf", url: "http://x/own.pdf" }]),
  });
  ok(r.ok && !r.recovered && !r.recoveredDoi, "recover: picking the record's own DOI by title is not flagged AI-recovered");
}


// ---------------------------------------------------------------- package seams

// Proxy handler: refuses without authorization, and refuses private targets.
{
  const deny = createOaFetchHandler({ authorize: () => false });
  const r1 = await deny(new Request("http://x/api", { method: "POST", body: JSON.stringify({ url: "https://example.org/a.pdf" }) }));
  ok(r1.status === 401, "server: an unauthorized request is refused (401)");

  const allow = createOaFetchHandler({ authorize: () => true });
  for (const bad of [
    "http://localhost/a.pdf",
    "http://127.0.0.1/a.pdf",
    "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.5/a.pdf",
    "http://[::1]/a.pdf",
    "https://example.org:8443/a.pdf",
    "https://user:pw@example.org/a.pdf",
    "file:///etc/passwd",
  ]) {
    const r = await allow(new Request("http://x/api", { method: "POST", body: JSON.stringify({ url: bad }) }));
    ok(r.status === 400, `server: refuses ${bad} (400)`);
  }
  const throws = createOaFetchHandler({ authorize: () => { throw new Error("db down"); } });
  const r3 = await throws(new Request("http://x/api", { method: "POST", body: "{}" }));
  ok(r3.status === 401, "server: an authorize hook that throws fails closed (401)");
}

// Brain adapter: parses fenced / prose-wrapped JSON, and a non-JSON reply throws
// (which the loop turns into a deterministic fallback).
{
  const fenced = makeRecoverBrain(async () => '```json\n{"thought":"t","action":"search_title","doi":"","pmid":"","pick":0,"url":""}\n```');
  ok((await fenced("x")).action === "search_title", "brain: a fenced JSON reply is parsed");
  const obj = makeRecoverBrain(async () => ({ action: "fetch_pdf", url: " http://a/b.pdf " }));
  const a = await obj("x");
  ok(a.action === "fetch_pdf" && a.url === "http://a/b.pdf" && a.pick === 0, "brain: an object reply is normalized");
  const junk = makeRecoverBrain(async () => "I think you should search");
  let threw = false;
  try {
    await junk("x");
  } catch {
    threw = true;
  }
  ok(threw, "brain: a non-JSON reply throws");
}

// Orchestrator: citations with no handle are reported, not crashed; results
// keep input order and ids; progress fires once per citation.
{
  let progress = 0;
  const res = await retrievePdfs(
    [{ id: "a" }, { id: "b", title: "" }],
    { fetcher: async () => { throw new Error("should not be called"); }, onResult: () => progress++ },
  );
  ok(res.length === 2 && res[0].id === "a" && res[1].id === "b", "retrieve: results keep input order and ids");
  ok(res.every((r) => !r.ok && /No title, DOI or PMID/.test(r.reason)), "retrieve: a citation with nothing to search by is reported, not fetched");
  ok(progress === 2, "retrieve: onResult fires once per citation");
}

// Orchestrator: an already-aborted run returns every citation as stopped.
{
  const ac = new AbortController();
  ac.abort();
  let threw = false;
  let res: Awaited<ReturnType<typeof retrievePdfs>> = [];
  try {
    res = await retrievePdfs([{ id: "a", doi: "10.1/x" }], { fetcher: async () => new Blob(), signal: ac.signal });
  } catch {
    threw = true;
  }
  ok(threw || (res.length === 1 && !res[0].ok), "retrieve: an aborted run fetches nothing");
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
