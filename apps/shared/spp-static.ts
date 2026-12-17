// Serves the SPP SDK 0.5.0 untouched under /spp/, with the cross-origin
// isolation headers its prover threads need. The SDK finds its workers, Wasm
// and circuits next to its own files, so it cannot go through a bundler; the
// apps load it at run time with import("/spp/js/index.js").
import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

export const SPP_DIR = resolve(import.meta.dirname, "..", "..", "node_modules", "spp-sdk");
export const ISOLATION = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

/** Answers /spp/... from the SDK package; false when the path is not under it. */
export function serveSpp(request: IncomingMessage, response: ServerResponse): boolean {
  const { pathname } = new URL(request.url ?? "/", "http://app");
  if (!pathname.startsWith("/spp/")) return false;
  const path = resolve(SPP_DIR, decodeURIComponent(pathname.slice("/spp/".length)));
  const inside = path.startsWith(join(SPP_DIR, "js") + sep) || path.startsWith(join(SPP_DIR, "dist") + sep);
  const info = inside ? statSync(path, { throwIfNoEntry: false }) : undefined;
  if (!info?.isFile()) {
    response.writeHead(404, ISOLATION).end();
    return true;
  }
  response.writeHead(200, {
    ...ISOLATION,
    "Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": "public, max-age=3600",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  createReadStream(path).pipe(response);
  return true;
}

/** The same for the Vite dev server. */
export const sppPlugin = () => ({
  name: "spp-static",
  configureServer(server: { middlewares: { use: (handler: (request: IncomingMessage, response: ServerResponse, next: () => void) => void) => void } }) {
    server.middlewares.use((request, response, next) => {
      if (!serveSpp(request, response)) next();
    });
  },
});
