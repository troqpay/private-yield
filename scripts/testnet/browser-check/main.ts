// Opens the v2 pool with the SPP browser SDK 0.5.0, syncs it through the
// bootnode and audits it with the view key handed in by run.ts. Returns each
// private transaction's outputs with the address that registered the note key.
import init, { Client, Storage } from "stellar-private-payments";

const RPC_URL = "https://soroban-testnet.stellar.org";
const BOOTNODE_URL = "http://127.0.0.1:18099";

interface RecoveredNote {
  pk: string;
  amount: string;
}
interface AuditedTx {
  ledger: number;
  outputs: unknown[];
  inputs: unknown[];
}

// The SDK's two type files disagree on the slot shape ({note: {note}} or
// {note}); accept both.
function recovered(slot: unknown): RecoveredNote | null {
  const note = (slot as { note?: { note?: RecoveredNote; pk?: string } } | null)?.note;
  if (note?.note?.pk) return note.note;
  return note?.pk ? (note as RecoveredNote) : null;
}
const fieldKey = (hex: string) => BigInt(hex).toString(16);

async function auditPool(viewKeyHex: string) {
  const status = document.getElementById("status")!;
  const [contractConfig, circuitLock] = await Promise.all([
    fetch("/deployments.json").then((response) => response.json()),
    fetch("/circuits.json").then((response) => response.json()),
  ]);
  await init();
  const databaseKey = crypto.getRandomValues(new Uint8Array(32));
  const storage = await Storage.open({ keyProvider: () => databaseKey, createNew: true });
  const client = await Client.new({
    rpcUrl: RPC_URL,
    storage,
    contractConfig,
    circuitLock,
    circuitsBaseUrl: new URL("/node_modules/stellar-private-payments/dist/circuits/", location.href).href,
    bootnodeUrl: BOOTNODE_URL,
  });
  status.textContent = "Syncing the pool…";
  await client.sync();

  const pool: string = contractConfig.pools[0].poolContractId;
  const authority = client.gvkAuthority(viewKeyHex);
  const audit = await authority.audit(pool);
  const txs: AuditedTx[] = [];
  for (let tx = await audit.nextTx(); tx; tx = await audit.nextTx()) txs.push(tx as AuditedTx);
  authority.free();

  const notes = txs.flatMap((tx) => [...tx.outputs, ...tx.inputs].map(recovered).filter((note) => note !== null));
  const lookup = await client.noteKeyOwnerLookup([...new Set(notes.map((note) => note.pk))]);
  const owners = new Map(lookup.owners.map((owner) => [fieldKey(owner.noteKey), owner.address]));
  const describe = (slot: unknown) => {
    const note = recovered(slot);
    return note ? { owner: owners.get(fieldKey(note.pk)) ?? null, amount: BigInt(note.amount).toString() } : null;
  };
  const result = {
    pool,
    registryFullySynced: lookup.registryFullySynced,
    txs: txs.map((tx) => ({ ledger: tx.ledger, outputs: tx.outputs.map(describe), inputs: tx.inputs.map(describe) })),
  };
  lookup.free();
  client.dispose();
  status.textContent = `Audited ${txs.length} private transactions.`;
  return result;
}

(window as unknown as { auditPool: typeof auditPool }).auditPool = auditPool;
document.getElementById("status")!.textContent = "Ready.";
