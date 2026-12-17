// Serves the built member apps and the SPP SDK, with the cross-origin
// isolation headers the SDK's prover threads need. One process, one app per
// host name: APP_HOSTS='{"pay.example":"troqpay","ref.example":"reference-client"}'.
// A host not listed gets the first app in APPS.
//
//   npm run build:apps && PORT=8080 node apps/shared/serve.ts
import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

import { ISOLATION, serveSpp } from "./spp-static.ts";

const ROOT = resolve(import.meta.dirname, "..");
const APPS = (process.env.APPS ?? "troqpay,reference-client").split(",");
const HOSTS = JSON.parse(process.env.APP_HOSTS ?? "{}") as Record<string, string>;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

// Scripts only from the app itself; the app talks to the network service, the
// RPC and the event archive over HTTPS, and nobody can frame it.
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self' https:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function serve(request: IncomingMessage, response: ServerResponse) {
  if (serveSpp(request, response)) return;
  const app = HOSTS[(request.headers.host ?? "").split(":")[0]] ?? APPS[0];
  const dir = join(ROOT, app, "dist");
  const { pathname } = new URL(request.url ?? "/", "http://app");
  let path = resolve(dir, `.${decodeURIComponent(pathname)}`);
  if (!path.startsWith(dir + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile()) path = join(dir, "index.html");
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) {
    response.writeHead(404, ISOLATION).end();
    return;
  }
  response.writeHead(200, {
    ...ISOLATION,
    "Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": path.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  createReadStream(path).pipe(response);
}

/** One request; an address that cannot be read gets a 400 and never ends the process. */
export const server = createServer((request, response) => {
  try {
    serve(request, response);
  } catch {
    response.writeHead(400, ISOLATION).end();
  }
});
if (process.argv[1] === import.meta.filename)
  server.listen(Number(process.env.PORT ?? 8080), () => console.log(`[apps] ${APPS.join(", ")} on ${process.env.PORT ?? 8080}`));
