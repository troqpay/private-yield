import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { keypairSigner, newRequest, signRequest } from "../../../packages/sdk/src/requests/index.ts";
import { readDeployment } from "../src/config.ts";
import { requestRoutes } from "../src/requests.ts";
import { SENDS_PER_DAY, tagRoutes } from "../src/tags.ts";
import { startService } from "./harness.ts";

const PRICE = { supply: 1_002_390_000_000n, funds: 1_003_124_455_781n, ledger: 6302600 };
const T0 = new Date("2026-12-20T10:00:00Z");
const hex = () => randomBytes(32).toString("hex");

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

type Who = Awaited<ReturnType<typeof service.signIn>>;

async function start() {
  service = await startService({ routes: (parts) => [...requestRoutes(parts, { current: async () => PRICE }), ...tagRoutes(parts)] });
  service.setClock(T0);
  const admit = async () => {
    const who = await service.signIn();
    await service.db.query("INSERT INTO accounts (account, note_key, leaf, status) VALUES ($1, $2, $3, 'admitted')", [who.account, hex(), hex()]);
    return who;
  };
  const tag = (who: Who, value: unknown) => service.call("POST", `/v1/accounts/${who.account}/tag`, { tag: value }, who.token);
  const request = async (payee: Who, expiresIn = 3600) => {
    const signed = await signRequest(
      newRequest({
        member: "reference-client",
        payee: { account: payee.account, name: "Northwind Supply Ltd", country: "DE" },
        amount: "250",
        reference: `INV-${hex().slice(0, 6)}`,
        settlement: readDeployment().settlement,
        expiresIn,
        now: T0,
      }),
      keypairSigner(payee.keypair),
    );
    const answer = await service.call("POST", "/v1/requests", signed, payee.token);
    expect(answer.status).toBe(201);
    return answer.body.id as string;
  };
  const send = (payee: Who, id: string, to: unknown) => service.call("POST", `/v1/requests/${id}/send`, { to }, payee.token);
  const list = async (who: Who) => {
    const answer = await service.call("GET", `/v1/accounts/${who.account}/requests`, undefined, who.token);
    expect(answer.status).toBe(200);
    return answer.body.requests as { id: string; status: string; newContact: boolean; sentAt: string }[];
  };
  return { admit, tag, request, send, list };
}

describe("choosing a tag", () => {
  it("takes a tag with or without the @, in lowercase, once in the network", async () => {
    const { admit, tag } = await start();
    const atlas = await admit();
    expect(await tag(atlas, "@Atlas")).toEqual({ status: 200, body: { account: atlas.account, tag: "atlas" } });
    expect((await service.call("GET", `/v1/accounts/${atlas.account}/tag`, undefined, atlas.token)).body.tag).toBe("atlas");
    const other = await admit();
    expect(await tag(other, "atlas")).toMatchObject({ status: 409, body: { error: "TagTaken" } });
  });

  it.each(["ab", "1atlas", "atlas corp", "a".repeat(21), "+5511999990000", "ana@example.com", "", 42])("refuses %j", async (value) => {
    const { admit, tag } = await start();
    expect((await tag(await admit(), value)).body.error).toBe("BadTag");
  });

  it("needs an active account, and acts only for the session's own", async () => {
    const { admit, tag } = await start();
    const fresh = await service.signIn();
    expect((await tag(fresh, "atlas")).body.error).toBe("NotAdmitted");
    const atlas = await admit();
    expect((await service.call("POST", `/v1/accounts/${atlas.account}/tag`, { tag: "atlas" }, fresh.token)).body.error).toBe("NotYourAccount");
    expect((await service.call("GET", `/v1/accounts/${atlas.account}/tag`, undefined, fresh.token)).body.error).toBe("NotYourAccount");
  });

  it("frees the old tag on a change and on release, for another account to take", async () => {
    const { admit, tag } = await start();
    const atlas = await admit();
    const other = await admit();
    await tag(atlas, "atlas");
    expect((await tag(atlas, "atlas_trading")).body.tag).toBe("atlas_trading");
    expect((await tag(other, "atlas")).status).toBe(200);
    expect(await service.call("POST", `/v1/accounts/${atlas.account}/tag/release`, {}, atlas.token)).toEqual({ status: 200, body: { account: atlas.account, tag: null } });
    expect((await tag(other, "atlas_trading")).status).toBe(200);
  });
});

describe("sending a request to a tag", () => {
  it("puts it in the payer's list as a new contact, and the payee learns nothing about the payer", async () => {
    const { admit, tag, request, send, list } = await start();
    const northwind = await admit();
    const atlas = await admit();
    await tag(atlas, "atlas");
    const id = await request(northwind);
    expect(await send(northwind, id, "@atlas")).toEqual({ status: 201, body: { id, sentTo: "atlas" } });
    expect(await list(atlas)).toMatchObject([{ id, status: "open", newContact: true, sentAt: T0.toISOString() }]);
    const shown = (await service.call("GET", `/v1/requests/${id}`)).body;
    expect(JSON.stringify(shown)).not.toContain(atlas.account);
    expect(Object.keys(shown).sort()).toEqual(["id", "link", "paidAt", "request", "status"]);
    // Sending it again to the same tag is the same answer; to another tag, a new request.
    expect((await send(northwind, id, "atlas")).status).toBe(200);
    const lumen = await admit();
    await tag(lumen, "lumen");
    expect((await send(northwind, id, "lumen")).body.error).toBe("AlreadySent");
  });

  it("refuses another account's request, an unknown tag, the payee's own and a blocked payee", async () => {
    const { admit, tag, request, send } = await start();
    const northwind = await admit();
    const atlas = await admit();
    await tag(atlas, "atlas");
    await tag(northwind, "northwind");
    const id = await request(northwind);
    expect((await send(atlas, id, "atlas")).body.error).toBe("NotYourAccount");
    expect(await send(northwind, id, "nobody_here")).toMatchObject({ status: 404, body: { error: "UnknownTag" } });
    expect((await send(northwind, id, "northwind")).body.error).toBe("OwnRequest");
    expect((await send(northwind, id, "+5511999990000")).body.error).toBe("BadTag");
    await service.db.query("UPDATE accounts SET blocked_at = $2 WHERE account = $1", [northwind.account, T0]);
    expect((await send(northwind, id, "atlas")).body.error).toBe("PayeeNotAdmitted");
  });

  it("refuses a request that is no longer open", async () => {
    const { admit, tag, request, send } = await start();
    const northwind = await admit();
    await tag(await admit(), "atlas");
    const cancelled = await request(northwind);
    await service.call("POST", `/v1/requests/${cancelled}/cancel`, {}, northwind.token);
    expect((await send(northwind, cancelled, "atlas")).body.error).toBe("Cancelled");
    const short = await request(northwind, 60);
    service.setClock(new Date(T0.getTime() + 61_000));
    expect((await send(northwind, short, "atlas")).body.error).toBe("Expired");
  });

  it(`stops a payee after ${SENDS_PER_DAY} sent in a day`, async () => {
    const { admit, tag, request, send } = await start();
    const northwind = await admit();
    await tag(await admit(), "atlas");
    for (let n = 0; n < SENDS_PER_DAY; n++)
      await service.db.query(
        "INSERT INTO requests (id, payee, member, amount, signed, expires_at, status, sent_to, sent_at) VALUES ($1, $2, 'reference-client', '1', '{}', $3, 'open', $2, $4)",
        [hex(), northwind.account, new Date(T0.getTime() + 3_600_000), new Date(T0.getTime() - 60_000)],
      );
    const id = await request(northwind);
    expect(await send(northwind, id, "atlas")).toMatchObject({ status: 429, body: { error: "TooManySent" } });
    // A day later they no longer count.
    await service.db.query("UPDATE requests SET sent_at = $2 WHERE payee = $1 AND sent_at IS NOT NULL", [northwind.account, new Date(T0.getTime() - 86_400_001)]);
    expect((await send(northwind, id, "atlas")).status).toBe(201);
  });
});

describe("the payer's list", () => {
  it("keeps only what the payer can still pay, and marks a payee it paid before as known", async () => {
    const { admit, tag, request, send, list } = await start();
    const northwind = await admit();
    const atlas = await admit();
    const someone = await admit();
    await tag(atlas, "atlas");
    const paid = await request(northwind);
    const open = await request(northwind);
    const takenByLink = await request(northwind);
    for (const id of [paid, open, takenByLink]) await send(northwind, id, "atlas");
    await service.db.query("UPDATE requests SET status = 'paid', payer = $2, paid_at = $3 WHERE id = $1", [paid, atlas.account, T0]);
    await service.call("POST", `/v1/requests/${takenByLink}/quote`, {}, someone.token);
    expect(await list(atlas)).toMatchObject([{ id: open, newContact: false }]);
    expect((await service.call("GET", `/v1/accounts/${atlas.account}/requests`, undefined, someone.token)).body.error).toBe("NotYourAccount");
  });

  it("drops a declined request, and with a block every later one from that payee", async () => {
    const { admit, tag, request, send, list } = await start();
    const northwind = await admit();
    const lumen = await admit();
    const atlas = await admit();
    await tag(atlas, "atlas");
    const first = await request(northwind);
    const second = await request(northwind);
    const third = await request(lumen);
    for (const [payee, id] of [[northwind, first], [northwind, second], [lumen, third]] as const) await send(payee, id, "atlas");
    expect((await service.call("POST", `/v1/requests/${third}/decline`, {}, northwind.token)).body.error).toBe("NotSentToYou");
    expect((await service.call("POST", `/v1/requests/${first}/decline`, {}, atlas.token)).body).toEqual({ id: first, declined: true, blocked: false });
    expect((await list(atlas)).map((row) => row.id).sort()).toEqual([second, third].sort());
    await service.call("POST", `/v1/requests/${third}/decline`, { block: true }, atlas.token);
    // The payee is not told it was blocked: sending still answers as before.
    const later = await request(lumen);
    expect((await send(lumen, later, "atlas")).status).toBe(201);
    expect((await list(atlas)).map((row) => row.id)).toEqual([second]);
  });
});
