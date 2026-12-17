// Fee charged and source account of each transaction, from Stellar RPC.
//
//   node scripts/testnet/tx-costs.ts <label>=<hash> ...
//
// Read-only. The source is who signed and paid; for a private payment it
// should be a relayer, never the payer.
import { readJson, server } from "./lib.ts";

const accounts = readJson<{ accounts: Record<string, { address: string }> }>("network.json", { accounts: {} }).accounts;
const nameOf = (address: string) =>
  Object.entries(accounts).find(([, account]) => account.address === address)?.[0] ?? address;

for (const arg of process.argv.slice(2)) {
  const [label, hash] = arg.includes("=") ? arg.split("=") : [arg.slice(0, 8), arg];
  const tx = await server.getTransaction(hash);
  if (tx.status === "NOT_FOUND") {
    console.log(`${label}: not found`);
    continue;
  }
  const envelope = tx.envelopeXdr;
  const inner = envelope.switch().name === "envelopeTypeTxFeeBump" ? envelope.feeBump().tx().innerTx().v1().tx() : envelope.v1().tx();
  const { StrKey } = await import("@stellar/stellar-sdk");
  const source = StrKey.encodeEd25519PublicKey(inner.sourceAccount().ed25519());
  const fee = Number(tx.resultXdr.feeCharged().toBigInt()) / 1e7;
  console.log(`${label}: ${tx.status} ledger ${tx.ledger}, fee ${fee.toFixed(7)} XLM, source ${nameOf(source)}`);
}
