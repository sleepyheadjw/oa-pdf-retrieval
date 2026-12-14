# oa-pdf-retrieval

Find, download and read **open-access** full-text PDFs for a list of citations. Extracted from Sieve's full-text stage (`src/lib/extract/{oa,sources,recover,pdf,text}.ts` and `src/app/api/oa-fetch/route.ts`) as a standalone TypeScript package with no Sieve, Supabase or React dependencies.

| Entry point | What it gives you | Runs in |
|---|---|---|
| `oa-pdf-retrieval` | discovery, recovery agent, `retrievePdfs` orchestrator, `proxyFetcher` | browser or Node, zero deps |
| `oa-pdf-retrieval/server` | guarded downloader (`directFetcher`, `downloadOaPdf`) and proxy handler (`createOaFetchHandler`) | Node 20+ |
| `oa-pdf-retrieval/text` | PDF → reading-order text with tables (`extractArticleText`), `pdfPageCount` | browser or Node, needs `pdfjs-dist` |

## How it works

1. **Discovery** (batched, keyless): OpenAlex → Europe PMC → Semantic Scholar → Crossref. Each citation gets an ordered list of candidate URLs.
2. **Download**: each candidate is tried in order. The downloader refuses private/loopback hosts (by name and resolved IP, on every redirect), requires `%PDF` magic, caps size at 50 MB, and follows a landing page's `citation_pdf_url` once.
3. **Recovery** (optional): for citations still without a PDF, a bounded agent searches Crossref by title, adopts a DOI only on a strict title/author/year match (or a model's judgment above a title-similarity floor), and downloads only URLs that discovery surfaced. Anything found this way is flagged `recovered: true` with a full `trace` for a human to confirm.

Open access only: paywalls, logins and bot challenges are never worked around — that candidate just fails.

## Install

```bash
npm install github:sleepyheadjw/oa-pdf-retrieval
npm install pdfjs-dist   # only if you use oa-pdf-retrieval/text
```

The package builds itself on install (`prepare` script). Node 20.3+.

## Use it in a Node pipeline

```ts
import { retrievePdfs } from "oa-pdf-retrieval";
import { directFetcher } from "oa-pdf-retrieval/server";
import { pdfPageCount, extractArticleText } from "oa-pdf-retrieval/text";

const results = await retrievePdfs(
  [
    { id: "s1", doi: "10.1371/journal.pmed.1000097" },
    { id: "s2", pmid: "33301246" },
    { id: "s3", title: "…", authors: ["Moher, David"], year: 2009 }, // title only → recovery
  ],
  { fetcher: directFetcher(), validate: pdfPageCount, concurrency: 3 },
);

for (const r of results) {
  if (!r.ok) console.log(r.id, "—", r.reason);
  else {
    if (r.recovered) console.log(r.id, "needs a human check:", r.recoveredDoi, r.trace);
    const { text, flags } = await extractArticleText(r.blob!);
  }
}
```

## Use it behind a browser UI

Browsers cannot download publisher PDFs directly (no CORS), so mount the proxy on your server and point the browser at it.

```ts
// server, e.g. Next.js app/api/oa-fetch/route.ts
import { createOaFetchHandler } from "oa-pdf-retrieval/server";
export const POST = createOaFetchHandler({
  authorize: async (req) => isSignedIn(req.headers.get("authorization")), // your session check — required
});
```

```ts
// browser
import { retrievePdfs, proxyFetcher } from "oa-pdf-retrieval";
import { pdfPageCount, configurePdfjs } from "oa-pdf-retrieval/text";

configurePdfjs({ workerSrc: "/pdfjs/pdf.worker.min.mjs" }); // copy from pdfjs-dist/build/
const fetcher = proxyFetcher({
  endpoint: "/api/oa-fetch",
  headers: async () => ({ authorization: `Bearer ${await getToken()}` }),
});
const results = await retrievePdfs(citations, { fetcher, validate: pdfPageCount });
```

## Optional: let an LLM drive recovery

Without a model, recovery uses a strict deterministic planner. With one, the model chooses each step, but the guardrails still apply in the loop.

```ts
import Anthropic from "@anthropic-ai/sdk";
import { makeRecoverBrain, retrievePdfs } from "oa-pdf-retrieval";

const client = new Anthropic();
const brain = makeRecoverBrain(async ({ system, user }) => {
  const msg = await client.messages.create({
    model: "claude-haiku-5-5",
    max_tokens: 400,
    system,
    messages: [{ role: "user", content: user }],
  });
  return msg.content.find((b) => b.type === "text")?.text ?? "";
});

await retrievePdfs(citations, { fetcher, brain });
```

`complete` may return raw text (fenced or not) or an already-parsed object; `req.schema` is a strict JSON schema for providers with structured output. If the call throws, that study falls back to the deterministic planner.

## Lower-level pieces

`findOaPdfUrls`, `oaCandidatesFor`, `recoverStudy`, `crossrefSearchByTitle`, `strictDoiMatch`, `semanticScholarOa`, `downloadOaPdf`, `openOaPdf` (streaming) and the pure text-layout functions (`reconstructPage`, `assembleArticle`) are all exported for custom pipelines.

## Tests

```bash
npm test           # offline: title gate, recovery guardrails, proxy auth/SSRF refusals, orchestrator
npm run test:live  # network: real lookups, downloads, text extraction, and the proxy handler end to end
```

## Known limits

- **OpenAlex without a key** shares a small free daily budget per IP; heavy use can make discovery come back thin. Semantic Scholar's keyless tier also rate-limits (handled as best-effort).
- **Bot challenges**: Europe PMC (Cloudflare) and PMC (`pmc.ncbi.nlm.nih.gov`) serve some networks a challenge page instead of the PDF. Those candidates fail cleanly; there's no workaround by design.

## Changes from the Sieve original

- Sieve's `Rec`/`Reference` replaced with a minimal `Citation { id, title?, authors?, year?, doi?, pmid? }`.
- Supabase auth replaced by a required `authorize` hook; the download and proxy logic is now callable directly (`directFetcher`) for server-side use.
- **Default User-Agent is now honest** (`Mozilla/5.0 (compatible; oa-pdf-retrieval/0.1)`, overridable). Sieve's spoofed desktop-Chrome string gets a 403 from Cloudflare-fronted hosts such as `doi.org`, because its TLS fingerprint isn't Chrome's.
- **Crossref title search filters by work type server-side.** For well-known papers the top results were otherwise all figure/table `component` DOIs (PRISMA 2009: all of the first 20), so title recovery found nothing.
- `retrievePdfs` added: Sieve's auto-fetch and recovery passes combined into one call, with no UI.
