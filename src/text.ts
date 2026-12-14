/**
 * Turning a journal PDF into clean, ordered text — no model involved.
 *
 * pdf.js hands back positioned text runs in content-stream order, which is not
 * reading order: a two-column article read naively interleaves its columns line
 * by line, and a table flattens into prose. This module rebuilds the layout
 * from geometry alone — a light XY-cut, the standard answer for two-column
 * journals — so what reaches the extraction step (human or model) reads the
 * way the article does. The quality here is load-bearing: the published
 * evaluations of model-based extraction found most errors came from mangled
 * PDF-to-text conversion, not from the models.
 *
 * Everything except the thin `extractArticleText` wrapper is pure geometry on
 * plain data. `extractArticleText` needs pdf.js (an optional peer dependency)
 * and works in Node and in the browser (see pdf.ts for the browser worker).
 *
 * Tolerances follow pdfplumber's published defaults (3pt snapping), scaled by
 * font size where that is sounder.
 *
 * Known limitation, accepted: on a page without enough two-column evidence to
 * vote a gutter (e.g. mostly table, plus a caption beside a sliver of body
 * text), side-by-side blocks render as "left | right" rows. Nothing is lost —
 * both halves are present, in the order the page reads — it is only labelled
 * like a table. Fixing it means full region-level layout analysis, which is
 * not worth its weight here.
 */
import { withPdf } from "./pdf.js";

export { withPdf, pdfPageCount, configurePdfjs } from "./pdf.js";

/** One positioned text run: baseline origin, width, font size, text. */
export interface TextItem {
  x: number;
  y: number;
  w: number;
  h: number;
  s: string;
}

/** One cell-sized run of a line, with its horizontal extent. */
interface Span {
  s: string;
  x0: number;
  x1: number;
}

interface Line {
  y: number;
  x0: number;
  x1: number;
  h: number;
  /** Text runs split at column-scale gaps — table cells, if this is a table row. */
  spans: Span[];
  cells: string[];
  /** Whether a run of neighbouring lines marked this one as tabular. */
  table: boolean;
}

export interface PageText {
  width: number;
  height: number;
  /** Lines in reading order. */
  lines: Line[];
  charCount: number;
}

export interface ExtractFlag {
  id: "scanned" | "gibberish" | "words";
  message: string;
}

export interface ExtractedText {
  /** The whole article, `[Page N]` markers included. */
  text: string;
  pages: number;
  charCount: number;
  flags: ExtractFlag[];
}

/* ------------------------------------------------------------------ lines */

/**
 * Cluster items into baseline lines. The tolerance folds superscripts —
 * reference markers and affiliation numbers sit a few points above the
 * baseline in a smaller font — into the line they belong to rather than
 * splitting them out as one-character "lines".
 */
function toLines(items: TextItem[], cellGapFor: (h: number) => number): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const groups: TextItem[][] = [];
  let currentY = Infinity;
  for (const it of sorted) {
    const tol = Math.max(2.5, 0.5 * it.h);
    if (groups.length && Math.abs(currentY - it.y) <= tol) {
      groups[groups.length - 1].push(it);
      currentY = Math.min(currentY, it.y);
    } else {
      groups.push([it]);
      currentY = it.y;
    }
  }
  return groups.map((g) => {
    g.sort((a, b) => a.x - b.x);
    const h = Math.max(...g.map((i) => i.h));
    const cellGap = cellGapFor(h);
    const spans: Span[] = [];
    let cell = "";
    let cellX0 = 0;
    let endX: number | null = null;
    const close = () => {
      if (cell.trim()) spans.push({ s: cell.replace(/\s+/g, " ").trim(), x0: cellX0, x1: endX ?? cellX0 });
      cell = "";
    };
    for (const it of g) {
      if (endX !== null && it.x - endX > cellGap) {
        close();
        cellX0 = it.x;
      } else if (endX !== null && it.x - endX > 0.25 * it.h) {
        cell += " ";
      }
      if (!cell) cellX0 = it.x;
      cell += it.s;
      endX = Math.max(endX ?? -Infinity, it.x + it.w);
    }
    close();
    return lineFromSpans(spans, Math.min(...g.map((i) => i.y)), h);
  });
}

function lineFromSpans(spans: Span[], y: number, h: number): Line {
  return {
    y,
    x0: Math.min(...spans.map((s) => s.x0)),
    x1: Math.max(...spans.map((s) => s.x1)),
    h,
    spans,
    cells: spans.map((s) => s.s),
    table: false,
  };
}

/* ----------------------------------------------------------------- gutter */

/**
 * Find the two-column gutter, if the page has one.
 *
 * Looked for row by row, not as an empty corridor down the whole page — a
 * full-width title or abstract block sits across the corridor on exactly the
 * pages that still have columns below it. A gutter is a row's *single* large
 * gap recurring at the same x across many rows. Rows with several gaps are
 * table rows and do not vote, which also keeps a table's column boundary from
 * being mistaken for a page gutter. The candidate is then rejected if most
 * rows run straight through it — the signature of a single-column page.
 */
function findGutter(items: TextItem[], width: number): number | null {
  const rows = new Map<number, TextItem[]>();
  for (const it of items) {
    const k = Math.round(it.y / 4);
    const row = rows.get(k);
    if (row) row.push(it);
    else rows.set(k, [it]);
  }
  const lo = 0.35 * width;
  const hi = 0.65 * width;
  const votes = new Map<number, number>();
  for (const row of rows.values()) {
    row.sort((a, b) => a.x - b.x);
    const gaps: number[] = [];
    let endX = -Infinity;
    for (const it of row) {
      if (endX > -Infinity && it.x - endX > Math.max(10, 1.5 * it.h)) {
        gaps.push((endX + it.x) / 2);
      }
      endX = Math.max(endX, it.x + it.w);
    }
    if (gaps.length === 1 && gaps[0] > lo && gaps[0] < hi) {
      const bin = Math.round(gaps[0] / 8) * 8;
      votes.set(bin, (votes.get(bin) ?? 0) + 1);
    }
  }
  let g = 0;
  let n = 0;
  for (const [x, v] of votes) {
    if (v > n) {
      n = v;
      g = x;
    }
  }
  if (n < 8) return null;
  let covering = 0;
  for (const row of rows.values()) {
    if (row.some((it) => it.x < g + 2 && it.x + it.w > g - 2)) covering++;
  }
  if (covering / rows.size > 0.6) return null;
  return g;
}

/* ------------------------------------------------------------------ tables */

/**
 * Mark table rows: a run of vertically adjacent lines that split into two or
 * more cells is a table; a lone line with a wide gap is layout noise. A cell
 * whose text wraps puts a single-cell continuation line inside the run, so a
 * run tolerates up to two single-cell lines between multi-cell ones — but only
 * multi-cell lines count toward the three the run needs to be believed.
 */
function markTables(lines: Line[]): void {
  let runStart = -1;
  let lastMulti = -1;
  let multiCount = 0;
  const closeRun = () => {
    if (runStart >= 0 && multiCount >= 3) {
      for (let j = runStart; j <= lastMulti; j++) lines[j].table = true;
    }
    runStart = -1;
    multiCount = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].cells.length >= 2) {
      if (runStart < 0) runStart = i;
      lastMulti = i;
      multiCount++;
    } else if (runStart >= 0 && i - lastMulti > 2) {
      closeRun();
    }
  }
  closeRun();
}

/* ------------------------------------------------------------------- page */

/**
 * Rebuild one page in reading order.
 *
 * With a gutter: items are split into left column, right column, and spanning
 * lines (title, abstract, full-width tables and captions). Spanning lines cut
 * the page into vertical bands, and within each band the left column is read
 * before the right — the order a person reads a two-column article in. Without
 * a gutter the lines simply run top to bottom.
 */
export function reconstructPage(items: TextItem[], width: number, height: number): PageText {
  const clean = items.filter((i) => i.s.trim());
  const charCount = clean.reduce((n, i) => n + i.s.length, 0);
  const cellGapFor = (h: number) => Math.max(10, 1.5 * h);

  // Page furniture — running headers, footers, page numbers — is page-wide by
  // nature, so the edge bands bypass column logic entirely. That keeps a
  // footer's line shape identical on every page, which is what lets the
  // assembly stage recognise and strip it by recurrence.
  const isEdge = (i: TextItem) => i.y >= 0.92 * height || i.y <= 0.08 * height;
  const edgeTop = clean.filter((i) => i.y >= 0.92 * height);
  const edgeBottom = clean.filter((i) => i.y <= 0.08 * height);
  const mid = clean.filter((i) => !isEdge(i));
  const gutter = findGutter(mid, width);

  let lines: Line[];
  const all = toLines(mid, cellGapFor);
  if (gutter === null) {
    lines = all;
    markTables(lines);
  } else {
    // Classify whole lines, not items: a full-width line — title, author list,
    // abstract, a table row — must survive intact even when none of its items
    // individually crosses the gutter. The tell that separates it from two
    // column lines merged at the same height is a cell gap sitting on the
    // gutter: merged columns have one, genuine full-width text does not.
    const spanLines: Line[] = [];
    const leftLines: Line[] = [];
    const rightLines: Line[] = [];
    for (const l of all) {
      // Only a line with exactly one gap can be two column lines merged at the
      // same height — the same rule the gutter vote uses. A line with several
      // gaps is a table row, and cutting one of its cell boundaries that
      // happens to sit near the gutter would tear the table in half. The ±15pt
      // slack covers captions and legends, which pair with body text at a
      // slightly different x than the columns proper.
      const cut =
        l.spans.length === 2 && l.spans[0].x1 < gutter + 15 && l.spans[1].x0 > gutter - 15;
      if (cut) {
        leftLines.push(lineFromSpans(l.spans.slice(0, 1), l.y, l.h));
        rightLines.push(lineFromSpans(l.spans.slice(1), l.y, l.h));
      } else if (l.x1 <= gutter) {
        leftLines.push(l);
      } else if (l.x0 >= gutter) {
        rightLines.push(l);
      } else {
        spanLines.push(l);
      }
    }
    // Tables are marked per stream so a left-column list cannot chain into a
    // right-column one at the same heights; full-width tables live in the
    // spanning stream and are marked there.
    markTables(leftLines);
    markTables(rightLines);
    markTables(spanLines);
    // Bands: each spanning line is a full-width break. Emit what sits above it
    // (left column first, then right), then the spanning line itself.
    lines = [];
    const emitBand = (bottom: number, top: number) => {
      const inBand = (l: Line) => l.y < top && l.y >= bottom;
      for (const bl of [...leftLines.filter(inBand), ...rightLines.filter(inBand)]) lines.push(bl);
    };
    let top = Infinity;
    for (const sl of spanLines) {
      emitBand(sl.y, top);
      lines.push(sl);
      top = sl.y;
    }
    emitBand(-Infinity, top);
  }
  lines = [...toLines(edgeTop, cellGapFor), ...lines, ...toLines(edgeBottom, cellGapFor)];
  return { width, height, lines, charCount };
}

/* --------------------------------------------------------------- assembly */

const normalise = (s: string) => s.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

const REFERENCES = /^(references|bibliography|literature cited|works cited)\.?\s*$/i;
const RESUME_AFTER_REFS = /^(appendix|supplementary|supporting information|table s?\d|figure s?\d)/i;

/**
 * Join the pages into one document: strip running headers, footers and page
 * numbers (a line recurring in the page-edge bands on several pages is
 * furniture, not content), cut the references list, repair end-of-line
 * hyphenation, and stamp `[Page N]` markers so an extracted value can cite the
 * page it came from.
 */
export function assembleArticle(pages: PageText[]): ExtractedText {
  // Furniture: normalised edge-band lines seen on enough pages. Digits are
  // wildcarded first so "July 2009 | Volume 6" matches across issues and page
  // numbers match each other.
  const edgeCounts = new Map<string, number>();
  const inEdge = (l: Line, p: PageText) => l.y > 0.92 * p.height || l.y < 0.08 * p.height;
  for (const p of pages) {
    const seen = new Set<string>();
    for (const l of p.lines) {
      if (!inEdge(l, p)) continue;
      const key = normalise(l.cells.join(" "));
      if (key && !seen.has(key)) {
        seen.add(key);
        edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
      }
    }
  }
  const furnitureMin = Math.max(3, Math.ceil(0.4 * pages.length));
  const isFurniture = (l: Line, p: PageText) => {
    if (!inEdge(l, p)) return false;
    const key = normalise(l.cells.join(" "));
    return !key || key === "#" || (edgeCounts.get(key) ?? 0) >= furnitureMin;
  };

  // Flatten, remembering page numbers for the markers and the references cut.
  const flat: { text: string; page: number; table: boolean }[] = [];
  pages.forEach((p, pi) => {
    for (const l of p.lines) {
      if (isFurniture(l, p)) continue;
      const text = l.table ? l.cells.join(" | ") : l.cells.join(" ");
      if (text) flat.push({ text, page: pi + 1, table: l.table });
    }
  });

  // References: drop everything from the heading on, resuming only for
  // appendices and supplementary tables that publishers place after it.
  const refsAt = flat.findIndex(
    (l, i) => i > flat.length / 2 && !l.table && REFERENCES.test(l.text),
  );
  let kept = flat;
  if (refsAt >= 0) {
    kept = flat.slice(0, refsAt);
    let resumed = false;
    for (const l of flat.slice(refsAt + 1)) {
      if (!resumed && RESUME_AFTER_REFS.test(l.text)) resumed = true;
      if (resumed) kept.push(l);
    }
  }

  // Emit with page markers and hyphenation repair: a line ending mid-word
  // continues on the next, so the two halves are joined and the hyphen dropped
  // — which is also what lets a verbatim quote spanning the break match later.
  const out: string[] = [];
  let page = 0;
  for (const l of kept) {
    if (l.page !== page) {
      page = l.page;
      out.push(`\n[Page ${page}]`);
    }
    const prev = out[out.length - 1];
    if (
      prev !== undefined &&
      !l.table &&
      /[a-z]-$/.test(prev) &&
      /^[a-z]/.test(l.text)
    ) {
      out[out.length - 1] = prev.slice(0, -1) + l.text;
    } else {
      out.push(l.text);
    }
  }
  const text = out.join("\n").trim();

  return {
    text,
    pages: pages.length,
    charCount: pages.reduce((n, p) => n + p.charCount, 0),
    flags: qualityFlags(text, pages),
  };
}

/* ------------------------------------------------------------------ flags */

/**
 * The honest-failure detectors: ways a PDF yields text that *looks* extracted
 * but should not be trusted, surfaced as flags rather than silently passed on.
 */
export function qualityFlags(text: string, pages: PageText[]): ExtractFlag[] {
  const flags: ExtractFlag[] = [];

  const sparse = pages.filter((p) => p.charCount < 100).length;
  if (pages.length > 0 && sparse / pages.length >= 0.5) {
    flags.push({
      id: "scanned",
      message:
        "Most pages have no text layer — this looks like a scanned PDF. Values will need to be entered by hand.",
    });
  }

  // Broken font encodings surface as private-use-area or replacement chars:
  // the page renders fine, the extracted text is gibberish.
  let bad = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0xe000 && c <= 0xf8ff) || c === 0xfffd) bad++;
  }
  if (text.length > 0 && bad / text.length > 0.01) {
    flags.push({
      id: "gibberish",
      message:
        "This PDF's fonts do not map back to real characters — the extracted text is unreliable.",
    });
  }

  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length > 200) {
    const mean = tokens.reduce((n, t) => n + t.length, 0) / tokens.length;
    const long = tokens.filter((t) => t.length > 20 && !/https?:|doi/i.test(t)).length;
    if (mean < 3 || mean > 9 || long / tokens.length > 0.02) {
      flags.push({
        id: "words",
        message:
          "Word boundaries look wrong in the extracted text — spacing may be unreliable.",
      });
    }
  }
  return flags;
}

/* ---------------------------------------------------------------- browser */

/** Rough token estimate for planning a model call over this text. */
export const approxTokens = (chars: number) => Math.round(chars / 4);

/**
 * The browser entry point: read every page of the PDF and rebuild the article.
 * Yields between pages so a long document does not freeze the tab.
 */
export async function extractArticleText(blob: Blob): Promise<ExtractedText> {
  return withPdf(blob, async (doc) => {
    const pages: PageText[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items: TextItem[] = [];
      for (const it of tc.items) {
        if (!("str" in it) || !it.str.trim()) continue;
        items.push({
          x: it.transform[4],
          y: it.transform[5],
          w: it.width,
          h: Math.abs(it.transform[3]) || it.height || 8,
          s: it.str,
        });
      }
      pages.push(reconstructPage(items, vp.width, vp.height));
      await new Promise((r) => setTimeout(r, 0));
    }
    return assembleArticle(pages);
  });
}
