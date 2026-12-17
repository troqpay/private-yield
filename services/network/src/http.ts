// Small HTTP helpers: JSON in and out, errors with a stable code, and a router.
import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_BODY = 64 * 1024;

export async function readJson(request: IncomingMessage): Promise<unknown> {
  if (!/^application\/json\b/.test(request.headers["content-type"] ?? "")) throw new HttpError(415, "UnsupportedMediaType", "send application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "TooLarge", "the body is over 64 KiB");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "BadJson", "the body is not JSON");
  }
}

export function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    ...headers,
  });
  response.end(text);
}

export interface Context {
  request: IncomingMessage;
  params: Record<string, string>;
  /** The client's address, for the limits. */
  peer: string;
  /** The signed-in account, on routes that need one. */
  account: string;
  body: () => Promise<unknown>;
}

export interface Route {
  method: "GET" | "POST";
  /** OpenAPI style: /v1/requests/{id} */
  path: string;
  /** Needs a session; the session's account is ctx.account. */
  auth: boolean;
  /** JSON in `body`, a page in `html` or a table in `csv`. */
  handle: (ctx: Context) => Promise<{ status?: number; body?: unknown; html?: string; csv?: string }>;
}

export function matcher(path: string): (pathname: string) => Record<string, string> | null {
  const names: string[] = [];
  const pattern = new RegExp(`^${path.replace(/[.]/g, "\\.").replace(/\{([a-zA-Z]+)\}/g, (_, name) => (names.push(name), "([^/]+)"))}$`);
  return (pathname) => {
    const match = pattern.exec(pathname);
    if (!match) return null;
    try {
      return Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1])]));
    } catch {
      throw new HttpError(400, "BadPath", "the address is not valid");
    }
  };
}

export function sendHtml(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
  });
  response.end(html);
}

export function sendCsv(response: ServerResponse, status: number, csv: string): void {
  response.writeHead(status, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Length": Buffer.byteLength(csv),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
  });
  response.end(csv);
}

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
