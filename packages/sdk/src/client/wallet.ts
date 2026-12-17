// A wallet the SDK can drive: an address plus the three signatures the SPP
// SDK asks for. `keypairWallet` keeps the key in the page, for the testnet
// clients; a browser extension or the Privy adapter can take its place.
import { hash, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

import { keypairSigner } from "../signing.ts";

export interface Wallet {
  address: string;
  /** SEP-53, base64 signature. */
  signMessage(message: string): Promise<string>;
  /** Signed envelope, base64 XDR. */
  signTransaction(envelope: string, networkPassphrase: string): Promise<string>;
  /** Signature of a Soroban authorization preimage (base64 XDR), base64. */
  signAuthEntry(preimage: string): Promise<string>;
}

export function keypairWallet(keypair: Keypair): Wallet {
  const message = keypairSigner(keypair);
  return {
    address: keypair.publicKey(),
    signMessage: message,
    async signTransaction(envelope, networkPassphrase) {
      if (networkPassphrase !== Networks.TESTNET) throw new Error("this wallet signs on testnet only");
      const transaction = TransactionBuilder.fromXDR(envelope, networkPassphrase);
      transaction.sign(keypair);
      return transaction.toXDR();
    },
    async signAuthEntry(preimage) {
      return keypair.sign(hash(Buffer.from(preimage, "base64"))).toString("base64");
    },
  };
}

/** The wallet in the shape the SPP SDK's Client.account takes. */
export const sppSigner = (wallet: Wallet) => ({
  getPublicKey: async () => wallet.address,
  signMessage: async (message: string) => ({ signedMessage: await wallet.signMessage(message), signerAddress: wallet.address }),
  signTransaction: async (envelope: string, options?: { networkPassphrase?: string }) => ({
    signedTxXdr: await wallet.signTransaction(envelope, options?.networkPassphrase ?? Networks.TESTNET),
    signerAddress: wallet.address,
  }),
  signAuthEntry: async (preimage: string) => ({ signedAuthEntry: await wallet.signAuthEntry(preimage), signerAddress: wallet.address }),
});

/**
 * The same, for a session the relayer signs and pays: the owner's wallet still
 * signs messages (its privacy keys), and the network service signs the
 * transaction as the relayer.
 */
export const relayedSigner = (wallet: Wallet, relayer: string, relay: (envelope: string) => Promise<string>) => ({
  ...sppSigner(wallet),
  signTransaction: async (envelope: string) => ({ signedTxXdr: await relay(envelope), signerAddress: relayer }),
  signAuthEntry: async () => {
    throw new Error("a relayed transfer needs no other authorization");
  },
});
