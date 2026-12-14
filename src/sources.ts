/**
 * Open-access sources beyond OpenAlex and Europe PMC, and the title-matching
 * that lets a record with no usable identifier be recovered by its name.
 *
 * OpenAlex + Europe PMC (in discover.ts) find the great majority of open-access PDFs.
 * These two widen the net for the rest, and both were chosen for the same two
 * reasons the originals were: they answer with `Access-Control-Allow-Origin: *`
 * so the browser can query them directly, and neither needs a key or an email.
 *
 *   - Crossref: the DOI registry. Its `link[]` sometimes advertises a full-text
 *     PDF, but often a text-mining or similarity link that is paywalled — so
 *     these are tried last and the downloader's %PDF sniff is the real gate.
 *     Its bibliographic search is what recovers a DOI from a title alone.
 *   - Semantic Scholar: its `openAccessPdf` field is a genuine OA copy when
 *     present (arXiv, an institutional repository, the publisher). But the
 *     unauthenticated tier is aggressively rate-limited — a first call often
 *     answers 429 — so it is strictly best-effort and never blocks a run.
 *
 * The title-match helpers are pure and deliberately strict: adopting the wrong
 * DOI would fetch the wrong paper's full text into a data-extraction sheet,
 * which is far worse than leaving the study for a human to find. The strict gate
 * here only ever adopts a near-exact match; the fuzzier judgment is left to the
 * recovery agent, where a human can see the trace.
 */
/** The slice of a citation the strict title gate checks against. */
export interface TitleRef {
  title: string;
  authors: string[];
  year: number | null;
}

/* --------------------------------------------------------- id normalizers */
// Shared with discover.ts, which composes these source clients.

export const bareDoi = (doi: string | undefined | null): string =>
  (doi ?? "").trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "").replace(/^doi:/, "");

export const barePmid = (pmid: string | undefined | null): string => (pmid ?? "").match(/\d+/)?.[0] ?? "";

export const httpOnly = (u: unknown): string | undefined =>
  typeof u === "string" && /^https?:\/\//.test(u) ? u : undefined;

/** A wait that a caller can abort, so a rate-limit backoff cancels with the run. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/* ------------------------------------------------------------- Crossref */

/**
 * Candidate PDF URLs Crossref advertises for a DOI, best-effort. These are the
 * least reliable candidates — many are text-mining links behind a paywall — so
 * a caller should try them only after the stronger sources, and lean on the
 * fetch route's PDF sniff to reject the ones that answer with a login page.
 */
export async function crossrefPdfLinks(doi: string, signal?: AbortSignal): Promise<string[]> {
  const id = bareDoi(doi);
  if (!id) return [];
  try {
    // The DOI goes in the path unencoded — Crossref expects the slashes raw,
    // and percent-encoding them makes it 404.
    const res = await fetch(`https://api.crossref.org/works/${id}`, {
      signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      message?: { link?: { URL?: string; "content-type"?: string; "intended-application"?: string }[] };
    };
    const links = body.message?.link ?? [];
    const urls = links
      .filter(
        (l) =>
          l["content-type"] === "application/pdf" ||
          l["intended-application"] === "text-mining" ||
          /\.pdf($|\?)/i.test(l.URL ?? ""),
      )
      .map((l) => httpOnly(l.URL))
      .filter((u): u is string => !!u);
    return [...new Set(urls)];
  } catch {
    return [];
  }
}

/** One work returned by a Crossref bibliographic search, trimmed to what we gate on. */
export interface CrossrefHit {
  doi: string;
  title: string;
  firstAuthor: string;
  year: number | null;
  type: string;
}

// Crossref returns figure, table and supplement DOIs as `component`, and
// registers datasets, peer reviews and grants that are never the article we
// want. Keep only the types that can be a readable paper.
const WORK_TYPES = new Set([
  "journal-article",
  "proceedings-article",
  "book-chapter",
  "book",
  "book-section",
  "book-part",
  "monograph",
  "reference-entry",
  "report",
  "report-component",
  "dissertation",
  "posted-content", // preprints
  "other",
]);

/**
 * Search Crossref for works whose bibliographic metadata matches a title.
 * Filtered to real work types; the caller decides which hit (if any) is the
 * same paper via the strict gate below or a model's judgment.
 */
export async function crossrefSearchByTitle(
  title: string,
  signal?: AbortSignal,
  rows = 5,
): Promise<CrossrefHit[]> {
  const q = title.trim();
  if (q.length < 8) return []; // too short to match on safely
  try {
    const p = new URLSearchParams({
      "query.bibliographic": q,
      rows: String(rows),
      select: "DOI,title,author,type,issued",
      // Filter server-side too: for a famous paper the top hits are otherwise
      // its figure and table `component` DOIs, which crowd the real article out
      // of the page entirely (PRISMA 2009: all 20 of the first 20 hits).
      filter: [...WORK_TYPES].map((t) => `type:${t}`).join(","),
    });
    const res = await fetch(`https://api.crossref.org/works?${p}`, {
      signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      message?: {
        items?: {
          DOI?: string;
          title?: string[];
          author?: { family?: string; name?: string }[];
          type?: string;
          issued?: { "date-parts"?: number[][] };
        }[];
      };
    };
    const out: CrossrefHit[] = [];
    for (const it of body.message?.items ?? []) {
      const type = it.type ?? "";
      if (!WORK_TYPES.has(type)) continue;
      const doi = bareDoi(it.DOI ?? "");
      const t = (it.title ?? [])[0] ?? "";
      if (!doi || !t) continue;
      const au = it.author?.[0];
      out.push({
        doi,
        title: t,
        firstAuthor: (au?.family ?? au?.name ?? "").trim(),
        year: it.issued?.["date-parts"]?.[0]?.[0] ?? null,
        type,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/* ------------------------------------------------------- Semantic Scholar */

/**
 * Genuine open-access PDF URLs from Semantic Scholar, keyed by record id.
 *
 * Best-effort throughout: the unauthenticated tier throttles hard, so a 429 is
 * expected and simply yields fewer results, never an error a caller has to
 * handle. Batched by identifier (DOI preferred, else PMID); the batch endpoint
 * returns results positionally, so results map back by index, not by id.
 */
export async function semanticScholarOa(
  items: { recId: string; doi?: string; pmid?: string }[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const rows = items
    .map((it) => {
      const doi = bareDoi(it.doi ?? "");
      const pmid = barePmid(it.pmid ?? "");
      const id = doi ? `DOI:${doi}` : pmid ? `PMID:${pmid}` : "";
      return id ? { recId: it.recId, id } : null;
    })
    .filter((r): r is { recId: string; id: string } => !!r);
  if (!rows.length) return out;

  const CHUNK = 100;
  for (let i = 0; i < rows.length; i += CHUNK) {
    if (signal?.aborted) return out;
    const slice = rows.slice(i, i + CHUNK);
    const results = await s2Batch(slice.map((r) => r.id), signal);
    if (!results) continue; // throttled or errored — skip this chunk quietly
    results.forEach((r, j) => {
      const url = httpOnly(r?.openAccessPdf?.url);
      if (url && slice[j]) out.set(slice[j].recId, url);
    });
  }
  return out;
}

type S2Paper = { openAccessPdf?: { url?: string | null } | null } | null;

/** One batch POST, with a single polite retry on a 429. Null on any failure. */
async function s2Batch(ids: string[], signal?: AbortSignal): Promise<S2Paper[] | null> {
  const url =
    "https://api.semanticscholar.org/graph/v1/paper/batch?fields=openAccessPdf";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (res.status === 429 && attempt === 0) {
        const after = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 8000) : 2000, signal);
        continue;
      }
      if (!res.ok) return null;
      const body = (await res.json()) as S2Paper[];
      return Array.isArray(body) ? body : null;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      return null;
    }
  }
  return null;
}

/* --------------------------------------------------- title-match gating */

/** Fold a title to a bag of comparable words: lowercase, unaccented, alphanumeric. */
export function normTitle(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip combining accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function titleTokens(s: string): Set<string> {
  const t = normTitle(s);
  return new Set(t ? t.split(" ") : []);
}

/** Word-overlap similarity of two titles, 0..1 (Jaccard over token sets). */
export function titleJaccard(a: string, b: string): number {
  const A = titleTokens(a);
  const B = titleTokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Loosely, an author's surname — the part before a comma, else the last word. */
export function surname(author: string): string {
  const a = author.trim();
  if (!a) return "";
  const comma = a.indexOf(",");
  const base = comma >= 0 ? a.slice(0, comma) : a.split(/\s+/).pop() ?? "";
  return normTitle(base);
}

/**
 * The one Crossref hit safe to adopt for a record without a model in the loop,
 * or null if none clears the bar. Deliberately conservative: a wrong DOI here
 * pours another paper's data into the sheet. Adopts a hit only when its title
 * matches near-exactly, and — where the record carries a year or an author to
 * check against — those agree too. When the record has neither, only an exact
 * normalized-title match is accepted.
 */
export function strictDoiMatch(
  ref: TitleRef,
  hits: CrossrefHit[],
): string | null {
  const refYear = ref.year;
  const refAuthor = ref.authors[0] ? surname(ref.authors[0]) : "";
  for (const hit of hits) {
    const sim = titleJaccard(ref.title, hit.title);
    const exact = normTitle(ref.title) === normTitle(hit.title) && !!normTitle(ref.title);
    if (sim < 0.9 && !exact) continue;

    const yearOk = refYear == null || hit.year == null || Math.abs(refYear - hit.year) <= 1;
    const authorOk = !refAuthor || !hit.firstAuthor || surname(hit.firstAuthor) === refAuthor;

    if (exact) {
      // An exact title with no disqualifying year/author mismatch is adoptable.
      if (yearOk && authorOk) return hit.doi;
      continue;
    }
    // A near-but-not-exact title must be corroborated by a matching year AND a
    // matching author, and the record must actually supply both to check.
    if (refYear != null && hit.year != null && yearOk && refAuthor && hit.firstAuthor && authorOk) {
      return hit.doi;
    }
  }
  return null;
}
