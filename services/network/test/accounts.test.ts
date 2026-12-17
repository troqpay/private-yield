import { createHash, randomBytes } from "node:crypto";
import { Keypair, nativeToScVal, type rpc } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { capabilities, DiscoveryError, wellKnown } from "../../../packages/sdk/src/network/index.ts";
import { accountRoutes } from "../src/accounts.ts";
import type { Chain } from "../src/chain.ts";
import { readDeployment } from "../src/config.ts";
import { startService } from "./harness.ts";

const hex = (bytes: Buffer) => `0x${bytes.toString("hex")}`;

/** The network as the service sees it: accounts, registrations and the allowlist. */
function fakeChain() {
  const state = { exists: new Set<string>(), registered: new Map<string, string>(), admitted: [] as string[], failNext: false, delayMs: 0 };
  const chain: Chain = {
    accountExists: async (account) => state.exists.has(account),
    registeredKeysHash: async (account) => state.registered.get(account) ?? null,
    leafOf: (noteKey, blinding) => `0x${createHash("sha256").update(noteKey + blinding).digest("hex")}`,
    admit: async (leaf) => {
      await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      if (state.failNext) {
        state.failNext = false;
        throw new Error("rpc down");
      }
      state.admitted.push(leaf);
      return randomBytes(32).toString("hex");
    },
  };
  /** A company with keys registered on the network. */
  const company = (keypair = Keypair.random()) => {
    const keys = { noteKey: hex(randomBytes(32)), encryptionKey: hex(randomBytes(1216)), membershipBlinding: hex(randomBytes(32)) };
    state.exists.add(keypair.publicKey());
    const hash = createHash("sha256").update(Buffer.concat([Buffer.from(keys.noteKey.slice(2), "hex"), Buffer.from(keys.encryptionKey.slice(2), "hex")]));
    state.registered.set(keypair.publicKey(), hash.digest("hex"));
    return { keypair, account: keypair.publicKey(), keys };
  };
  return { state, chain, company };
}

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

async function start() {
  const fake = fakeChain();
  service = await startService({ routes: (parts) => accountRoutes(parts, fake.chain) });
  return fake;
}

describe("activation", () => {
  it("admits a registered account once, with the leaf the service computes", async () => {
    const { state, chain, company } = await start();
    const { keypair, account, keys } = company();
    const { token } = await service.signIn(keypair);
    const first = await service.call("POST", "/v1/accounts/activate", { account, ...keys }, token);
    expect(first).toMatchObject({ status: 201, body: { account, status: "admitted" } });
    expect(state.admitted).toEqual([chain.leafOf(keys.noteKey, keys.membershipBlinding)]);
    const again = await service.call("POST", "/v1/accounts/activate", { account, ...keys }, token);
    expect(again).toEqual({ status: 200, body: first.body });
    expect(state.admitted).toHaveLength(1);
  });

  it("keeps the member whose app opened the account, and refuses an unknown member", async () => {
    const { company } = await start();
    const first = company();
    const { token } = await service.signIn(first.keypair);
    expect((await service.call("POST", "/v1/accounts/activate", { account: first.account, ...first.keys, member: "nobody" }, token)).body.error).toBe("UnknownMember");
    expect((await service.call("POST", "/v1/accounts/activate", { account: first.account, ...first.keys, member: "troqpay" }, token)).status).toBe(201);
    expect((await service.db.query<{ member: string }>("SELECT member FROM accounts WHERE account = $1", [first.account]))[0].member).toBe("troqpay");
  });

  it("two activations at once make one entry", async () => {
    const { state, company } = await start();
    state.delayMs = 200;
    const { keypair, account, keys } = company();
    const { token } = await service.signIn(keypair);
    const answers = await Promise.all([1, 2].map(() => service.call("POST", "/v1/accounts/activate", { account, ...keys }, token)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(state.admitted).toHaveLength(1);
  });

  it("refuses keys other than the registered ones, so the browser cannot pick the entry", async () => {
    const { state, company } = await start();
    const { keypair, account, keys } = company();
    const { token } = await service.signIn(keypair);
    const someoneElses = company().keys;
    for (const sent of [{ ...keys, noteKey: someoneElses.noteKey }, { ...keys, encryptionKey: someoneElses.encryptionKey }, someoneElses])
      expect(await service.call("POST", "/v1/accounts/activate", { account, ...sent }, token)).toMatchObject({ status: 403, body: { error: "KeysNotRegistered" } });
    expect(state.admitted).toEqual([]);
  });

  it("refuses another account, an unregistered one and bad keys", async () => {
    const { state, company } = await start();
    const me = company();
    const other = company();
    const { token } = await service.signIn(me.keypair);
    expect((await service.call("POST", "/v1/accounts/activate", { account: other.account, ...other.keys }, token)).body.error).toBe("NotYourAccount");
    const fresh = await service.signIn();
    expect((await service.call("POST", "/v1/accounts/activate", { account: fresh.account, ...me.keys }, fresh.token)).body.error).toBe("NotRegistered");
    expect((await service.call("POST", "/v1/accounts/activate", { account: me.account, ...me.keys, noteKey: "0x12" }, token)).body.error).toBe("BadNoteKey");
    expect((await service.call("POST", "/v1/accounts/activate", { account: me.account, ...me.keys })).body.error).toBe("NoSession");
    expect(state.admitted).toEqual([]);
  });

  it("can try again when the network fails", async () => {
    const { state, company } = await start();
    const { keypair, account, keys } = company();
    const { token } = await service.signIn(keypair);
    state.failNext = true;
    expect((await service.call("POST", "/v1/accounts/activate", { account, ...keys }, token)).body.error).toBe("AdmissionFailed");
    expect((await service.call("POST", "/v1/accounts/activate", { account, ...keys }, token)).status).toBe(201);
    expect(state.admitted).toHaveLength(1);
  });
});

describe("discovery", () => {
  /** Stellar RPC that answers from the fake network. */
  const rpcOf = (state: ReturnType<typeof fakeChain>["state"], lie: { noKeys?: boolean } = {}) =>
    ({
      getLedgerEntries: async (key: any) => {
        if (key.switch().name === "account") {
          const id = key.account().accountId().ed25519();
          const found = [...state.exists].some((name) => Keypair.fromPublicKey(name).rawPublicKey().equals(id));
          return { entries: found ? [{}] : [] };
        }
        const owner = key.contractData().key().vec()[1].address().accountId().ed25519();
        const name = [...state.registered.keys()].find((account) => Keypair.fromPublicKey(account).rawPublicKey().equals(owner));
        if (!name || lie.noKeys) return { entries: [] };
        const val = nativeToScVal({ keys_hash: Buffer.from(state.registered.get(name)!, "hex") });
        return { entries: [{ val: { contractData: () => ({ val: () => val }) } }] };
      },
    }) as unknown as Pick<rpc.Server, "getLedgerEntries">;

  it("tells missing, unregistered, registered, admitted and blocked apart", async () => {
    const { state, company } = await start();
    const registry = readDeployment().contracts.public_key_registry;
    const ask = (account: string) => capabilities(service.url, account, { rpc: rpcOf(state), registry });

    expect((await ask(Keypair.random().publicKey())).state).toBe("missing");
    const bare = Keypair.random().publicKey();
    state.exists.add(bare);
    expect((await ask(bare)).state).toBe("unregistered");
    const registered = company();
    expect(await ask(registered.account)).toEqual({ account: registered.account, state: "registered", accepts: [] });
    const { token } = await service.signIn(registered.keypair);
    await service.call("POST", "/v1/accounts/activate", { account: registered.account, ...registered.keys }, token);
    const admitted = await ask(registered.account);
    expect(admitted.state).toBe("admitted");
    expect(admitted.accepts).toEqual([readDeployment().settlement]);
    await service.db.query("UPDATE accounts SET blocked_at = now() WHERE account = $1", [registered.account]);
    expect(await ask(registered.account)).toEqual({ account: registered.account, state: "blocked", accepts: [] });
  });

  it("does not take the service's word for what the network shows", async () => {
    const { state, company } = await start();
    const registry = readDeployment().contracts.public_key_registry;
    const registered = company();
    await expect(capabilities(service.url, registered.account, { rpc: rpcOf(state, { noKeys: true }), registry })).rejects.toThrow(DiscoveryError);
  });

  it("publishes what the network accepts at /.well-known/privatepay.json", async () => {
    await start();
    const known = await wellKnown(service.url);
    expect(known.profiles).toEqual(["privatepay/1"]);
    expect(known.settlements).toEqual([readDeployment().settlement]);
    expect(known.limits.maxValiditySeconds).toBe(30 * 24 * 60 * 60);
    expect(known.bootnode).toBeNull();
  });

  it("names the bootnode when the service has one", async () => {
    service = await startService({ routes: (parts) => accountRoutes(parts, fakeChain().chain, { bootnode: "https://bootnode.test" }) });
    expect((await wellKnown(service.url)).bootnode).toBe("https://bootnode.test");
  });
});
