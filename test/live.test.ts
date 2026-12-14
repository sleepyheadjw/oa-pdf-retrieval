// Live smoke test against the real sources (needs network): one citation by
// DOI (a PLOS landing page, exercising the citation_pdf_url follow), an arXiv
// paper by DOI, and one by title only (exercising recovery). Then reads one
// result to text. A PMID-only citation is reported but not asserted: its only
// copies are on Europe PMC / PMC, which serve some networks a bot challenge.
//
//   npm run test:live
import { retrievePdfs } from "../src/index.ts";
import { directFetcher } from "../src/server.ts";
import { pdfPageCount, extractArticleText } from "../src/text.ts";

let failed = 0;
const ok = (c: boolean, m: string) => {
  console.log((c ? "ok  " : "FAIL") + " - " + m);
  if (!c) failed++;
};

const results = await retrievePdfs(
  [
    { id: "prisma-doi", doi: "https://doi.org/10.1371/journal.pmed.1000097" },
    { id: "bnt-pmid", pmid: "33301246" },
    { id: "attention-doi", doi: "10.48550/arXiv.1706.03762" },
    {
      id: "prisma-title",
      title: "Preferred reporting items for systematic reviews and meta-analyses: the PRISMA statement",
      authors: ["Moher, David"],
      year: 2009,
    },
  ],
  {
    fetcher: directFetcher(),
    validate: pdfPageCount,
    onResult: (r, p) =>
      console.log(`  [${p.done}/${p.total}] ${r.id}: ${r.ok ? `${r.pages} pages via ${r.via} from ${r.origin}` : r.reason}`),
  },
);

const by = Object.fromEntries(results.map((r) => [r.id, r]));
console.log("info - prisma-doi attempts:", JSON.stringify(by["prisma-doi"].attempts), by["prisma-doi"].trace?.map((s) => s.result.split("\n")[0]));
ok(by["prisma-doi"].ok && (by["prisma-doi"].pages ?? 0) > 0, "live: found PRISMA by DOI");
ok(by["attention-doi"].ok && (by["attention-doi"].pages ?? 0) > 0, "live: found an arXiv paper by DOI");
console.log(`info - BNT162b2 by PMID only: ${by["bnt-pmid"].ok ? "found" : "not found"} (${by["bnt-pmid"].attempts.map((a) => a.reason).join("; ") || by["bnt-pmid"].reason})`);
ok(
  by["prisma-title"].ok && by["prisma-title"].via === "recovery" && by["prisma-title"].recovered,
  "live: recovered PRISMA from its title alone, flagged for human confirmation",
);
if (by["prisma-title"].trace) {
  for (const s of by["prisma-title"].trace) console.log(`    ${s.n}. ${s.tool}(${s.detail.split("\n")[0].slice(0, 70)}) → ${s.result.split("\n")[0]}`);
}

if (by["prisma-doi"].blob) {
  const t = await extractArticleText(by["prisma-doi"].blob);
  ok(t.text.includes("27-item checklist"), `live: text extraction reads the article (${t.text.length} chars)`);
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall live checks passed");
process.exit(failed ? 1 : 0);
