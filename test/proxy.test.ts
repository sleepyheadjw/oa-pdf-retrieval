// npm run test:live also runs this.
// End-to-end: browser-side proxyFetcher -> local HTTP server running createOaFetchHandler -> real host.
import http from "node:http";
import { retrievePdfs, proxyFetcher } from "../src/index.ts";
import { createOaFetchHandler } from "../src/server.ts";

const handler = createOaFetchHandler({ authorize: (req) => req.headers.get("authorization") === "Bearer test-token" });
const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const r = await handler(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers as any, body: Buffer.concat(chunks) }));
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const endpoint = `http://127.0.0.1:${(server.address() as any).port}/api/oa-fetch`;

let failed = 0;
const ok = (c: boolean, m: string) => { console.log((c ? "ok  " : "FAIL") + " - " + m); if (!c) failed++; };

const good = proxyFetcher({ endpoint, headers: () => ({ authorization: "Bearer test-token" }) });
const [r] = await retrievePdfs([{ id: "a", doi: "10.48550/arXiv.1706.03762" }], { fetcher: good, recover: false });
ok(r.ok && (r.blob?.size ?? 0) > 100_000, `proxy: PDF downloaded through the handler (${r.blob?.size} bytes from ${r.origin})`);

const bad = proxyFetcher({ endpoint, headers: () => ({ authorization: "Bearer wrong" }) });
let msg = "";
try { await bad("https://arxiv.org/pdf/1706.03762"); } catch (e) { msg = (e as Error).message; }
ok(msg === "You are not signed in.", `proxy: wrong token refused ("${msg}")`);

let msg2 = "";
try { await good("http://169.254.169.254/latest/meta-data"); } catch (e) { msg2 = (e as Error).message; }
ok(/not a fetchable URL/.test(msg2), `proxy: metadata address refused ("${msg2}")`);

let msg3 = "";
try { await good("https://example.com/"); } catch (e) { msg3 = (e as Error).message; }
ok(/web page, not a PDF/.test(msg3), `proxy: an HTML page is rejected ("${msg3}")`);

server.close();
process.exit(failed ? 1 : 0);
