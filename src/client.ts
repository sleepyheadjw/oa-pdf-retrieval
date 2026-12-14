/**
 * Downloading through your own proxy route, for browser apps. Publisher hosts
 * do not send CORS headers, so a browser cannot fetch their PDFs directly; mount
 * `createOaFetchHandler` from `oa-pdf-retrieval/server` and point this at it.
 */
import type { Fetcher } from "./types.js";

export interface ProxyFetcherOptions {
  /** Where the handler is mounted, e.g. "/api/oa-fetch". */
  endpoint: string;
  /** Extra headers per request — typically `{ authorization: "Bearer <token>" }`. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
}

/** A `Fetcher` that POSTs `{ url }` to your proxy and returns the PDF it streams back. */
export function proxyFetcher(opts: ProxyFetcherOptions): Fetcher {
  return async (url, signal) => {
    const extra = opts.headers ? await opts.headers() : {};
    const res = await fetch(opts.endpoint, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", ...extra },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `The server answered ${res.status}.`);
    }
    return res.blob();
  };
}
