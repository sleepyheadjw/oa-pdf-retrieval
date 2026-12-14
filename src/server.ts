/**
 * Downloading one open-access PDF, server-side (Node 20+; uses node:dns).
 *
 * Two ways to use it:
 *   - In a backend or pipeline, `directFetcher()` / `downloadOaPdf()` fetch the
 *     file straight from the host. No proxy is needed off the browser.
 *   - Behind a browser UI, `createOaFetchHandler()` is a web-standard
 *     `(Request) => Response` handler (Next.js route, Hono, Bun, Deno, Workers
 *     with node compat…) that the browser's `proxyFetcher()` calls, because
 *     publisher hosts almost never send CORS headers on their PDFs. Nothing is
 *     stored — the body is piped through and forgotten.
 *
 * The handler takes a required `authorize` hook: an open fetch-anything proxy
 * is an abuse magnet (free bandwidth, SSRF probing), so put your own session
 * check there.
 *
 * SSRF guards: http(s) only, default ports only, no credentials in the URL, and
 * private/loopback/link-local hosts are refused — by name AND by resolved IP,
 * on every redirect hop, before connecting. The response must actually look
 * like a PDF (%PDF magic in the first kilobyte) or it is rejected, which also
 * filters the HTML landing pages some "oa_url"s turn out to be.
 *
 * Two things make the fetch actually succeed on the free-but-fussy hosts a
 * person can download from by hand:
 *   1. Browser-like request headers (a browser Accept set, a language, and a
 *      same-origin Referer) with an honest User-Agent. Hosts that still answer
 *      with a bot challenge (Cloudflare "Just a moment…", NCBI's "Preparing to
 *      download") are not worked around: that copy fails and the next
 *      candidate is tried.
 *   2. A one-level `citation_pdf_url` follow: when a URL turns out to be the
 *      article's landing page, its HTML almost always advertises the real PDF
 *      in a <meta name="citation_pdf_url"> tag. We read that, re-check it against
 *      the full SSRF bar, and fetch it once.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import type { Fetcher } from "./types.js";

/** Default size cap: generous for scanned articles, enforced mid-stream. */
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
/** Default budget for connecting and reaching the PDF (not for streaming it). */
export const DEFAULT_TIMEOUT_MS = 20_000;
/** How much of a landing page to read while hunting for its citation_pdf_url. */
const HTML_SCAN_LIMIT = 512 * 1024;

/**
 * The default User-Agent: honest, but browser-compatible in form. An earlier
 * version sent a full desktop-Chrome string; Cloudflare-fronted hosts (doi.org
 * among them) flag a Chrome UA whose TLS fingerprint is plainly not Chrome and
 * answer 403, while an honest identifier passes. Override with `userAgent`.
 */
export const DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; oa-pdf-retrieval/0.1)";

function fail(message: string, status: number) {
  return Response.json({ error: message }, { status });
}

/** A download failure, with the HTTP status a proxy should report for it. */
export class FetchError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** True for an IPv4 literal in any private / loopback / special-use range. */
function isPrivateV4(address: string): boolean {
  const m = address.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return true; // not a clean dotted-quad — refuse rather than guess
  const a = Number(m[1]);
  const b = Number(m[2]);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** True for any address — v4 or v6 — that must never be fetched from the server. */
function isPrivateAddr(address: string, family: number): boolean {
  if (family === 4) return isPrivateV4(address);
  const a = address.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (a === "::1" || a === "::" || a === "") return true;
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); // IPv4-mapped
  if (mapped) return isPrivateV4(mapped[1]);
  if (/^f[cd]/.test(a)) return true; // fc00::/7 unique-local
  if (/^fe[89ab]/.test(a)) return true; // fe80::/10 link-local
  return false;
}

function blockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  // Any IPv6 literal (URL hostnames keep the brackets, so a colon means IPv6).
  if (h.includes(":") || h.includes("[")) return true;
  // IPv4 literals: refuse the private/special ranges outright.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isPrivateV4(h);
  return false;
}

/**
 * Resolve a hostname and confirm every address it maps to is public.
 *
 * The string checks in blockedHost cannot see where a DNS name actually points:
 * an attacker-registered domain with an A record for 169.254.169.254 or 127.0.0.1
 * passes them. This closes that gap by resolving the name (which also validates a
 * bare IP literal, returned as-is) and refusing if ANY resolved address is
 * private, loopback or link-local. Called on every hop, so a redirect into a
 * private host is refused before the connection is made. A name that will not
 * resolve is refused too — a real open-access host always resolves.
 */
async function resolvesToPublicOnly(hostname: string): Promise<boolean> {
  try {
    const addrs = await dnsLookup(hostname, { all: true, verbatim: true });
    return addrs.length > 0 && addrs.every((a) => !isPrivateAddr(a.address, a.family));
  } catch {
    return false;
  }
}

function parseTarget(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  if (u.username || u.password) return null;
  if (blockedHost(u.hostname)) return null;
  return u;
}

/** The headers a real browser sends, so a bot wall serves the file, not a page. */
function browserHeaders(u: URL, userAgent: string, referer?: string): Record<string, string> {
  return {
    "user-agent": userAgent,
    accept:
      "application/pdf,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    referer: referer ?? `${u.protocol}//${u.host}/`,
  };
}

/**
 * Follow a URL to its final response, checking every hop against the SSRF bar
 * (host string AND resolved IP) BEFORE the connection is made — so a redirect
 * into a private/loopback host is refused rather than merely noticed after the
 * fact. Returns the final (non-redirect) response and the URL it came from.
 */
async function openUpstream(
  target: URL,
  signal: AbortSignal,
  userAgent: string,
  referer?: string,
): Promise<{ res: Response; finalUrl: string }> {
  const MAX_REDIRECTS = 5;
  let current = target;
  for (let hop = 0; ; hop++) {
    if (blockedHost(current.hostname) || !(await resolvesToPublicOnly(current.hostname))) {
      throw new FetchError("That link resolves to a host this server will not fetch.", 502);
    }
    const res = await fetch(current, {
      redirect: "manual",
      signal,
      headers: browserHeaders(current, userAgent, referer),
    });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return { res, finalUrl: current.toString() };
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) {
      throw new FetchError("The link redirected too many times.", 502);
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new FetchError("The link redirected to a URL this server cannot read.", 502);
    }
    if (
      (next.protocol !== "https:" && next.protocol !== "http:") ||
      (next.port && next.port !== "80" && next.port !== "443") ||
      next.username ||
      next.password
    ) {
      throw new FetchError("The link redirected somewhere this server will not follow.", 502);
    }
    current = next;
  }
}

interface Prefix {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  chunks: Uint8Array[];
  len: number;
  head: Uint8Array;
}

/** Read a stream's first kilobyte (enough for the PDF magic), reader left open. */
async function readPrefix(body: ReadableStream<Uint8Array>): Promise<Prefix> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let len = 0;
  while (len < 1024) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    len += value.length;
  }
  const head = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) {
    head.set(c, off);
    off += c.length;
  }
  return { reader, chunks, len, head };
}

/** A real PDF says so in its first kilobyte. */
function looksPdf(head: Uint8Array): boolean {
  return new TextDecoder("latin1").decode(head.subarray(0, 1024)).includes("%PDF-");
}

/** Cheap HTML sniff, so we only spend the scan budget on pages that might help. */
function looksHtml(head: Uint8Array, contentType: string | null): boolean {
  if (contentType && /text\/html|application\/xhtml/i.test(contentType)) return true;
  const s = new TextDecoder("latin1").decode(head.subarray(0, 1024)).toLowerCase();
  return s.includes("<!doctype html") || s.includes("<html") || s.includes("<meta");
}

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

/**
 * Pull the citation_pdf_url a Highwire/Google-Scholar-style landing page
 * advertises. Attribute order and quoting vary across publishers, so scan each
 * <meta> tag and read its content when the tag names citation_pdf_url.
 */
function findCitationPdf(html: string): string | null {
  const metaRe = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(html))) {
    const tag = m[0];
    if (!/citation_pdf_url/i.test(tag)) continue;
    const c = tag.match(/\bcontent\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))/i);
    const raw = c?.[2] ?? c?.[3] ?? c?.[4];
    if (raw) return decodeEntities(raw.trim());
  }
  return null;
}

/**
 * Read a not-a-PDF response as HTML (up to the scan limit) and return the PDF
 * URL it advertises, re-checked against the SSRF bar. Consumes and closes the
 * reader either way.
 */
async function pdfUrlFromLanding(prefix: Prefix, finalUrl: string): Promise<URL | null> {
  const chunks = [...prefix.chunks];
  let len = prefix.len;
  while (len < HTML_SCAN_LIMIT) {
    const { done, value } = await prefix.reader.read();
    if (done) break;
    chunks.push(value);
    len += value.length;
  }
  await prefix.reader.cancel().catch(() => {});
  const buf = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) {
    buf.set(c.subarray(0, Math.max(0, buf.length - off)), off);
    off += c.length;
  }
  const html = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  const found = findCitationPdf(html);
  if (!found) return null;
  let abs: string;
  try {
    abs = new URL(found, finalUrl).toString();
  } catch {
    return null;
  }
  return parseTarget(abs);
}

/** Stream a sniffed-PDF response through, enforcing the byte cap mid-stream. */
function streamPdf(prefix: Prefix, maxBytes: number): ReadableStream<Uint8Array> {
  const { reader, chunks, len } = prefix;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      sent = len;
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      sent += value.length;
      if (sent > maxBytes) {
        await reader.cancel().catch(() => {});
        controller.error(new Error("PDF larger than the size limit."));
        return;
      }
      controller.enqueue(value);
    },
    cancel() {
      void reader.cancel().catch(() => {});
    },
  });
  return stream;
}

/**
 * Resolve one target to a streaming PDF response: fetch it; if it is the file,
 * stream it; if it is a landing page, follow its citation_pdf_url once and
 * stream that. Throws a FetchError describing why on any miss.
 */
async function resolveToPdf(
  target: URL,
  signal: AbortSignal,
  maxBytes: number,
  userAgent: string,
): Promise<ReadableStream<Uint8Array>> {
  const { res, finalUrl } = await openUpstream(target, signal, userAgent);
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new FetchError(`The host answered ${res.status}.`, 502);
  }
  const prefix = await readPrefix(res.body);
  if (looksPdf(prefix.head)) return streamPdf(prefix, maxBytes);

  // Not a PDF. If it reads like a landing page, follow the PDF it advertises.
  if (looksHtml(prefix.head, res.headers.get("content-type"))) {
    const pdfUrl = await pdfUrlFromLanding(prefix, finalUrl);
    if (pdfUrl) {
      const { res: res2 } = await openUpstream(pdfUrl, signal, userAgent, finalUrl);
      if (!res2.ok || !res2.body) {
        await res2.body?.cancel().catch(() => {});
        throw new FetchError(`The linked PDF answered ${res2.status}.`, 502);
      }
      const prefix2 = await readPrefix(res2.body);
      if (looksPdf(prefix2.head)) return streamPdf(prefix2, maxBytes);
      await prefix2.reader.cancel().catch(() => {});
      throw new FetchError("The page's linked PDF was not a PDF either.", 415);
    }
  } else {
    await prefix.reader.cancel().catch(() => {});
  }
  throw new FetchError("That link answers with a web page, not a PDF.", 415);
}

export interface DownloadOptions {
  signal?: AbortSignal;
  /** Budget for connecting and reaching the PDF. Default 20 s. */
  timeoutMs?: number;
  /** Size cap, enforced mid-stream. Default 50 MB. */
  maxBytes?: number;
  /** User-Agent to send. Default `DEFAULT_USER_AGENT`. */
  userAgent?: string;
}

/**
 * Open one open-access URL as a PDF byte stream, following a landing page's
 * citation_pdf_url once. Throws a `FetchError` (with a status a proxy can
 * report) when the URL is refused, unreachable, or not a PDF.
 *
 * The timeout covers connecting and reading headers / landing-page HTML — the
 * work before streaming starts. It is cleared once the PDF response is in hand,
 * so a big PDF on a slow link is not cut off mid-body.
 */
export async function openOaPdf(url: string, opts: DownloadOptions = {}): Promise<ReadableStream<Uint8Array>> {
  const target = parseTarget(url);
  if (!target) throw new FetchError("That is not a fetchable URL.", 400);
  const connect = new AbortController();
  const timer = setTimeout(() => connect.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([connect.signal, opts.signal]) : connect.signal;
  try {
    return await resolveToPdf(target, signal, opts.maxBytes ?? DEFAULT_MAX_BYTES, opts.userAgent ?? DEFAULT_USER_AGENT);
  } catch (e) {
    if (e instanceof FetchError) throw e;
    if (opts.signal?.aborted) throw e;
    throw new FetchError("The host did not answer in time.", 504);
  } finally {
    clearTimeout(timer);
  }
}

/** Download one open-access URL to a Blob (application/pdf). See `openOaPdf`. */
export async function downloadOaPdf(url: string, opts: DownloadOptions = {}): Promise<Blob> {
  const stream = await openOaPdf(url, opts);
  const bytes = await new Response(stream).arrayBuffer();
  return new Blob([bytes], { type: "application/pdf" });
}

/** A `Fetcher` that downloads directly from the host — for Node pipelines. */
export function directFetcher(opts: Omit<DownloadOptions, "signal"> = {}): Fetcher {
  return (url, signal) => downloadOaPdf(url, { ...opts, signal });
}

export interface HandlerOptions extends Omit<DownloadOptions, "signal"> {
  /**
   * Decide whether this request may use the proxy — check your own session or
   * API key here. Required: pass `() => true` only for a server no one else can
   * reach.
   */
  authorize: (request: Request) => boolean | Promise<boolean>;
}

/**
 * A web-standard POST handler: body `{ "url": "<open-access URL>" }`, answers
 * with the PDF bytes or `{ "error": "..." }`. Mount it wherever your framework
 * takes a `(Request) => Response`, e.g. in Next.js:
 *
 *   export const POST = createOaFetchHandler({ authorize: mySessionCheck });
 */
export function createOaFetchHandler(opts: HandlerOptions): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    let allowed = false;
    try {
      allowed = await opts.authorize(request);
    } catch {
      allowed = false;
    }
    if (!allowed) return fail("You are not signed in.", 401);

    let body: { url?: unknown };
    try {
      body = await request.json();
    } catch {
      return fail("Bad request.", 400);
    }
    if (typeof body.url !== "string" || !parseTarget(body.url)) return fail("That is not a fetchable URL.", 400);
    try {
      const stream = await openOaPdf(body.url, { ...opts, signal: request.signal });
      return new Response(stream, {
        headers: { "content-type": "application/pdf", "cache-control": "no-store" },
      });
    } catch (e) {
      if (e instanceof FetchError) return fail(e.message, e.status);
      return fail("The host did not answer in time.", 504);
    }
  };
}
