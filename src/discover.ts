/**
 * Finding open-access PDF URLs for a batch of citations.
 *
 * Discovery uses keyless, CORS-friendly sources — OpenAlex first, Europe PMC
 * after, then Semantic Scholar and Crossref as best-effort widening — batched,
 * and with no mailto: a faster request pool is not worth handing a third party
 * the user's address. It runs unchanged in a browser or in Node 18+. Only the
 * *download* needs a server in a browser, because PDF hosts do not send CORS
 * headers (see `oa-pdf-retrieval/server`).
 *
 * Candidate URLs per study, in order of how often they are really a PDF:
 *   1. OpenAlex best_oa_location.pdf_url — the file itself, when known;
 *   2. Europe PMC's render URL for the article's PMCID — very reliable for
 *      biomedical work, and OpenAlex often has no pdf_url even for gold OA;
 *   3. Semantic Scholar's openAccessPdf;
 *   4. OpenAlex open_access.oa_url — frequently a landing page, which the
 *      downloader follows via its citation_pdf_url or rejects;
 *   5. Crossref-advertised links — least reliable, tried last.
 */
import type { Citation } from "./types.js";
import {
  bareDoi,
  barePmid,
  httpOnly,
  crossrefPdfLinks,
  semanticScholarOa,
} from "./sources.js";

const BATCH = 50;

/** Citations an OA lookup can even attempt — it needs a DOI or a PMID to ask by. */
export function oaSearchable<C extends Citation>(recs: C[]): C[] {
  return recs.filter((r) => bareDoi(r.doi) || barePmid(r.pmid));
}

interface Candidates {
  direct?: string;
  pmc?: string;
  /** Semantic Scholar's advertised open-access copy — genuine OA when present. */
  s2?: string;
  landing?: string;
  /** Crossref-advertised links — least reliable, tried last. */
  crossref?: string[];
}

/* --------------------------------------------------------------- OpenAlex */
type Work = {
  doi?: string;
  ids?: { pmid?: string; pmcid?: string };
  best_oa_location?: { pdf_url?: string | null } | null;
  open_access?: { oa_url?: string | null } | null;
};

async function openAlexPass(
  recs: Citation[],
  found: Map<string, Candidates>,
  signal?: AbortSignal,
) {
  const sel = "doi,ids,best_oa_location,open_access";
  const run = async (pool: Citation[], field: "doi" | "pmid", key: (r: Citation) => string, back: (w: Work) => string) => {
    const lookup = new Map(pool.map((r) => [key(r), r]));
    const keys = [...lookup.keys()];
    for (let i = 0; i < keys.length; i += BATCH) {
      if (signal?.aborted) return;
      const p = new URLSearchParams({
        filter: `${field}:${keys.slice(i, i + BATCH).join("|")}`,
        select: sel,
        "per-page": String(BATCH),
      });
      const res = await fetch(`https://api.openalex.org/works?${p}`, { signal });
      if (!res.ok) throw new Error(`OpenAlex answered ${res.status}.`);
      const body = (await res.json()) as { results?: Work[] };
      for (const w of body.results ?? []) {
        const rec = lookup.get(back(w));
        if (!rec) continue;
        const c = found.get(rec.id) ?? {};
        c.direct ??= httpOnly(w.best_oa_location?.pdf_url);
        c.landing ??= httpOnly(w.open_access?.oa_url);
        // ids.pmcid is patchy in OpenAlex, but free to use when present.
        const pmcid = w.ids?.pmcid?.match(/PMC\d+/)?.[0];
        if (pmcid) c.pmc ??= `https://europepmc.org/articles/${pmcid}?pdf=render`;
        if (c.direct || c.landing || c.pmc) found.set(rec.id, c);
      }
    }
  };
  await run(recs.filter((r) => bareDoi(r.doi)), "doi", (r) => bareDoi(r.doi), (w) => bareDoi(w.doi ?? ""));
  await run(
    recs.filter((r) => !bareDoi(r.doi) && barePmid(r.pmid)),
    "pmid",
    (r) => barePmid(r.pmid),
    (w) => barePmid(w.ids?.pmid ?? ""),
  );
}

/* ------------------------------------------------------------- Europe PMC */
type PmcResult = {
  doi?: string;
  pmid?: string;
  pmcid?: string;
  fullTextUrlList?: { fullTextUrl?: { documentStyle?: string; availability?: string; url?: string }[] };
};

async function europePmcPass(
  recs: Citation[],
  found: Map<string, Candidates>,
  signal?: AbortSignal,
) {
  const need = recs.filter((r) => !found.get(r.id)?.pmc);
  const byDoi = new Map(need.filter((r) => bareDoi(r.doi)).map((r) => [bareDoi(r.doi), r]));
  const byPmid = new Map(
    need.filter((r) => !bareDoi(r.doi) && barePmid(r.pmid)).map((r) => [barePmid(r.pmid), r]),
  );
  const terms = [
    ...[...byDoi.keys()].map((d) => `DOI:"${d}"`),
    ...[...byPmid.keys()].map((p) => `EXT_ID:${p}`),
  ];
  for (let i = 0; i < terms.length; i += 25) {
    if (signal?.aborted) return;
    const q = encodeURIComponent(terms.slice(i, i + 25).join(" OR "));
    const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${q}&resultType=core&format=json&pageSize=100`;
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Europe PMC answered ${res.status}.`);
    const body = (await res.json()) as { resultList?: { result?: PmcResult[] } };
    for (const w of body.resultList?.result ?? []) {
      const rec = byDoi.get(bareDoi(w.doi ?? "")) ?? byPmid.get(barePmid(w.pmid ?? ""));
      if (!rec) continue;
      // Prefer the PDF URL the record itself advertises as open access; fall
      // back to the render endpoint for its PMCID.
      const advertised = (w.fullTextUrlList?.fullTextUrl ?? []).find(
        (u) => u.documentStyle === "pdf" && /open access/i.test(u.availability ?? "") && httpOnly(u.url),
      )?.url;
      const pmcid = w.pmcid?.match(/PMC\d+/)?.[0];
      const pmc = advertised ?? (pmcid ? `https://europepmc.org/articles/${pmcid}?pdf=render` : undefined);
      if (!pmc) continue;
      const c = found.get(rec.id) ?? {};
      c.pmc ??= pmc;
      found.set(rec.id, c);
    }
  }
}

/* ----------------------------------------------- Semantic Scholar (best-effort) */

/**
 * Widen the net with Semantic Scholar's open-access copies, for records that
 * still have no strong (direct or PMC) candidate. One batched, best-effort call
 * — its unauthenticated tier throttles hard, so a throttled response simply
 * yields fewer finds and never costs the earlier sources.
 */
async function semanticScholarPass(
  recs: Citation[],
  found: Map<string, Candidates>,
  signal?: AbortSignal,
) {
  const need = recs.filter((r) => {
    const c = found.get(r.id);
    return !c?.direct && !c?.pmc;
  });
  if (!need.length) return;
  const oa = await semanticScholarOa(
    need.map((r) => ({ recId: r.id, doi: r.doi, pmid: r.pmid })),
    signal,
  );
  for (const [recId, url] of oa) {
    const c = found.get(recId) ?? {};
    c.s2 ??= url;
    found.set(recId, c);
  }
}

/* -------------------------------------------------------- Crossref (best-effort) */

/**
 * Last resort: Crossref's advertised links, only for records that have no
 * candidate at all after every other source. A per-DOI crawl, so it is kept
 * sequential and capped — the residual it runs against is small, and these
 * links are the least likely to actually be a free PDF.
 */
async function crossrefPass(
  recs: Citation[],
  found: Map<string, Candidates>,
  signal?: AbortSignal,
) {
  const need = recs.filter((r) => bareDoi(r.doi) && !found.has(r.id));
  const MAX = 40;
  for (const rec of need.slice(0, MAX)) {
    if (signal?.aborted) return;
    const links = await crossrefPdfLinks(rec.doi!, signal);
    if (!links.length) continue;
    const c = found.get(rec.id) ?? {};
    c.crossref = links;
    found.set(rec.id, c);
  }
}

/**
 * Candidate PDF URLs per record id, best first, for every record with a known
 * open-access copy. A record with no entry has none — upload is the only route.
 *
 * Four sources, tried in order of reliability and cost: OpenAlex and Europe PMC
 * (fast, batched, cover most work), then Semantic Scholar and Crossref as a
 * best-effort widening for whatever the first two miss. Any source but the first
 * can fail without costing the others.
 */
export async function findOaPdfUrls(
  recs: Citation[],
  signal?: AbortSignal,
): Promise<Map<string, string[]>> {
  const found = new Map<string, Candidates>();
  await openAlexPass(recs, found, signal);
  // A failing later source should never cost an earlier source's finds.
  for (const pass of [europePmcPass, semanticScholarPass, crossrefPass]) {
    if (signal?.aborted) break;
    try {
      await pass(recs, found, signal);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") break;
      /* This source stood a chance; the others' finds stand without it. */
    }
  }
  const out = new Map<string, string[]>();
  for (const [recId, c] of found) {
    const urls = [
      ...new Set(
        [c.direct, c.pmc, c.s2, c.landing, ...(c.crossref ?? [])].filter(
          (u): u is string => !!u,
        ),
      ),
    ];
    if (urls.length) out.set(recId, urls);
  }
  return out;
}

/**
 * Candidate PDF URLs for a single identifier pair, for the recovery agent to
 * try after it has recovered a DOI or PMID a record was missing. A thin wrapper
 * over the same discovery the batch path uses.
 */
export async function oaCandidatesFor(
  doi: string,
  pmid: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!bareDoi(doi) && !barePmid(pmid)) return [];
  const rec: Citation = { id: "q", doi, pmid };
  const map = await findOaPdfUrls([rec], signal);
  return map.get("q") ?? [];
}
