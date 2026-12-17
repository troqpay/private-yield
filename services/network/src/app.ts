// The PrivatePay Network service: one handler for every /v1 route, with the
// session check and the limits in front of them.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

import { checkSessionProof, SessionError } from "../../../packages/sdk/src/session.ts";
import type { Deployment } from "./config.ts";
import type { Db } from "./db.ts";
import { type Context, HttpError, matcher, readJson, type Route, send, sendCsv, sendHtml } from "./http.ts";
import { Limiter } from "./limits.ts";

export const SESSION_SECONDS = 60 * 60;
export const OPENAPI = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));

export interface AppOptions {
  db: Db;
  deployment: Deployment;
  /** The name session proofs must carry, usually the service's public URL. */
  audience: string;
  now?: () => Date;
  /** Header with the client's address set by the proxy in front, e.g. x-real-ip. */
  peerHeader?: string;
  limits?: { perPeer: number; perAccount: number; sessionsPerPeer: number; windowMs: number };
  /** More routes, added by the other modules. */
  routes?: (app: AppParts) => Route[];
}

export interface AppParts {
  db: Db;
  deployment: Deployment;
  audience: string;
  now: () => Date;
}

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function createApp(options: AppOptions) {
  const { db, deployment, audience } = options;
  const now = options.now ?? (() => new Date());
  const limits = options.limits ?? { perPeer: 300, perAccount: 60, sessionsPerPeer: 30, windowMs: 60_000 };
  const clock = () => now().getTime();
  const perPeer = new Limiter(limits.perPeer, limits.windowMs, clock);
  const perAccount = new Limiter(limits.perAccount, limits.windowMs, clock);
  const sessionsPerPeer = new Limiter(limits.sessionsPerPeer, limits.windowMs, clock);

  const base: Route[] = [
    { method: "GET", path: "/v1/health", auth: false, handle: async () => ({ body: { ok: true, network: deployment.settlement.network } }) },
    { method: "GET", path: "/v1/openapi.json", auth: false, handle: async () => ({ body: OPENAPI }) },
    {
      method: "POST",
      path: "/v1/sessions",
      auth: false,
      handle: async (ctx) => {
        if (!sessionsPerPeer.take(ctx.peer)) throw new HttpError(429, "RateLimited", "too many sessions from this address");
        let claim;
        try {
          claim = checkSessionProof(await ctx.body(), audience, now());
        } catch (error) {
          if (error instanceof SessionError) throw new HttpError(401, "BadSessionProof", error.message);
          throw error;
        }
        const token = randomBytes(32).toString("base64url");
        const expiresAt = new Date(now().getTime() + SESSION_SECONDS * 1000);
        await db.transaction(async (tx) => {
          const spent = await tx.query("INSERT INTO session_nonces (nonce, account) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING nonce", [claim.nonce, claim.account]);
          if (spent.length === 0) throw new HttpError(401, "BadSessionProof", "this proof was used already");
          await tx.query("DELETE FROM sessions WHERE expires_at < $1", [now()]);
          // A proof is good for five minutes, so a day-old nonce has no use.
          await tx.query("DELETE FROM session_nonces WHERE used_at < $1", [new Date(now().getTime() - 86_400_000)]);
          await tx.query("INSERT INTO sessions (token_hash, account, expires_at) VALUES ($1, $2, $3)", [tokenHash(token), claim.account, expiresAt]);
        });
        return { status: 201, body: { token, account: claim.account, expiresAt: expiresAt.toISOString() } };
      },
    },
    { method: "GET", path: "/v1/sessions/current", auth: true, handle: async (ctx) => ({ body: { account: ctx.account } }) },
  ];
  const routes = [...base, ...(options.routes?.({ db, deployment, audience, now }) ?? [])].map((route) => ({ ...route, match: matcher(route.path) }));

  async function accountOf(request: IncomingMessage): Promise<string> {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    if (!token) throw new HttpError(401, "NoSession", "sign in first: POST /v1/sessions");
    const [row] = await db.query<{ account: string }>("SELECT account FROM sessions WHERE token_hash = $1 AND expires_at > $2", [tokenHash(token), now()]);
    if (!row) throw new HttpError(401, "NoSession", "the session ended; sign in again");
    return row.account;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const peerHeader = options.peerHeader ? request.headers[options.peerHeader] : undefined;
    const peer = (typeof peerHeader === "string" && peerHeader.split(",")[0].trim()) || request.socket.remoteAddress || "unknown";
    try {
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key",
          "Access-Control-Max-Age": "600",
        });
        response.end();
        return;
      }
      if (!perPeer.take(peer)) throw new HttpError(429, "RateLimited", "too many requests from this address");
      const { pathname } = new URL(request.url ?? "/", "http://service");
      let found: { route: Route; params: Record<string, string> } | undefined;
      let pathKnown = false;
      for (const route of routes) {
        const params = route.match(pathname);
        if (!params) continue;
        pathKnown = true;
        if (route.method === request.method) {
          found = { route, params };
          break;
        }
      }
      if (!found) throw pathKnown ? new HttpError(405, "MethodNotAllowed", "method not allowed") : new HttpError(404, "NotFound", "no such route");
      const { route, params } = found;
      const account = route.auth ? await accountOf(request) : "";
      if (route.auth && route.method === "POST" && !perAccount.take(account)) throw new HttpError(429, "RateLimited", "too many changes from this account");
      let parsed: Promise<unknown> | undefined;
      const ctx: Context = { request, params, peer, account, body: () => (parsed ??= readJson(request)) };
      // A change sent again with the same Idempotency-Key gets the first answer.
      const key = route.auth && route.method === "POST" ? request.headers["idempotency-key"] : undefined;
      const routeName = `${route.method} ${pathname}`;
      if (typeof key === "string") {
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new HttpError(400, "BadIdempotencyKey", "Idempotency-Key is 8 to 64 letters, digits, - or _");
        const [saved] = await db.query<{ route: string; status: number; response: unknown }>(
          "SELECT route, status, response FROM idempotency WHERE account = $1 AND key = $2",
          [account, key],
        );
        if (saved && saved.route !== routeName) throw new HttpError(422, "IdempotencyKeyReused", "this key was used for another change");
        if (saved) return send(response, saved.status, saved.response);
      }
      const result = await route.handle(ctx);
      const status = result.status ?? 200;
      if (typeof key === "string" && status < 300)
        await db.query("INSERT INTO idempotency (account, key, route, status, response) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [
          account,
          key,
          routeName,
          status,
          JSON.stringify(result.body),
        ]);
      if (result.html !== undefined) sendHtml(response, status, result.html);
      else if (result.csv !== undefined) sendCsv(response, status, result.csv);
      else send(response, status, result.body);
    } catch (error) {
      if (error instanceof HttpError) send(response, error.status, { error: error.code, message: error.message });
      else {
        console.error("[network]", error);
        send(response, 500, { error: "Internal", message: "something went wrong" });
      }
    }
  }

  return { handle, routes: routes.map(({ method, path, auth }) => ({ method, path, auth })) };
}

/** For write routes: the account named in the body must be the signed-in one. */
export function ownAccount(ctx: Context, account: unknown): string {
  if (account !== ctx.account) throw new HttpError(403, "NotYourAccount", "a session can only act for its own account");
  return ctx.account;
}
