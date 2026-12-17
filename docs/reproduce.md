# Deploy it yourself

This guide takes a clean Linux machine to your own copy of the v2 deployment on
Stellar Testnet: a DeFindex vault that invests in Blend, a private pool that
holds the vault's shares, and a full cycle of deposits, private payments and
withdrawals. Everything uses test accounts and test assets.

If you only want to check the existing deployment, you need no key and no SPP
tool: follow [Check the deployment](#check-the-deployment) and stop there.

| Part | Time |
|---|---|
| Check the existing deployment | 2 minutes |
| Compile the SPP contracts and tools (steps 1 and 2) | about an hour, most of it unattended |
| Deploy, open the wallets and run the cycle (steps 3 to 6) | about 40 minutes |

## Check the deployment

Node.js 22.18 or newer.

```bash
git clone https://github.com/troqpay/private-yield.git && cd private-yield
npm ci
npm run check                                          # tests, types and build, offline
npm run reconcile                                      # the invariants, on the live contracts
npm run failures                                       # what the contracts must refuse, simulated
npm run replay                                         # the recorded full cycle on the accounting model
node scripts/testnet/extend.ts --check --min-days 30   # nothing expires soon
```

Each command exits 1 when something is wrong. `npm run reconcile` also writes
its readings to `evidence/`.

## 1. Tools

| Tool | Version used | What for |
|---|---|---|
| Node.js | 22.18 or newer | The scripts |
| [Stellar CLI](https://developers.stellar.org/docs/tools/cli/install-cli) | 30.1.0 | Accounts, deploys and signatures |
| `spp` | `cli-v0.5.0` | Private wallets, proofs and the allowlist |
| Docker, or Podman | any recent one | Compiling the SPP contracts |
| `git`, `curl`, `tar` | | |

```bash
curl -fsSL https://nethermindeth.github.io/stellar-private-payments/install.sh | sh -s -- --version cli-v0.5.0
spp disclaimer   # read it: the tool is a proof of concept, unaudited. Step 5 asks you to accept it
```

## 2. SPP contracts, circuits and tools

Upstream does not publish compiled contracts, so you compile them from the
pinned tag. The scripts look for the result in `SPP_HOME`:

```bash
export SPP_HOME=$HOME/.local/share/privatepay/spp-0.5.0
mkdir -p $SPP_HOME/bin $SPP_HOME/circuits
git clone --branch cli-v0.5.0 https://github.com/NethermindEth/stellar-private-payments spp && cd spp
git rev-parse HEAD   # 95f1e4590b3ef0bec5d836d2f51d2b47b42e290e
```

The contracts. The script compiles in the pinned image and writes
`contracts.json` with every hash:

```bash
bash scripts/build-contracts.sh --out $SPP_HOME/contracts
```

With Podman, put an executable file named `docker` first in your `PATH`:

```bash
#!/usr/bin/env bash
if [[ "${1:-}" == run ]]; then shift; exec podman run --userns=keep-id --security-opt label=disable "$@"; fi
exec podman "$@"
```

The view key generator and the bootnode, in the same image (with Podman, add
`--userns=keep-id --security-opt label=disable`):

```bash
IMG=docker.io/stellar/stellar-cli:28.0.0-rust1.97.1-slim-trixie-amd64@sha256:14fe8ca0eb76de7eeaedc977c6d68cb1e5ea2d7ab2e7dc3c43b5389247aed2d0
mkdir -p /tmp/spp-cargo /tmp/spp-target
docker run --rm --user "$(id -u):$(id -g)" --entrypoint bash \
  -v "$PWD":/w -v /tmp/spp-cargo:/ch -v /tmp/spp-target:/target \
  -e CARGO_HOME=/ch -e CARGO_TARGET_DIR=/target -w /w $IMG \
  -c 'cargo build --locked --release -p gvkey-gen && cargo build --locked --release --manifest-path tools/bootnode/Cargo.toml'
cp /tmp/spp-target/release/gvkey-gen /tmp/spp-target/release/bootnode $SPP_HOME/bin/
```

The circuits, from the release package:

```bash
curl -fsSLO https://github.com/NethermindEth/stellar-private-payments/releases/download/cli-v0.5.0/dist.tar.gz
echo "32b7aeff41e91248e2a2a4544d6c18db86dfd644ff400c513b88f8d31c53298a  dist.tar.gz" | sha256sum -c
tar xzf dist.tar.gz -C $SPP_HOME ./circuits ./circuits.json && mv $SPP_HOME/circuits.json $SPP_HOME/circuits/
```

Your contract hashes should equal those in
[`build.json`](../deployments/testnet/v2/build.json): the same source in the
same image gives the same bytes.

## 3. Deploy

Back in this repository. `PP_DEPLOYMENT_DIR` keeps your deployment apart from
the one recorded here; without it the scripts find the existing contracts and
read them back instead of creating yours.

```bash
export PP_DEPLOYMENT_DIR=$PWD/deployments/testnet/mine
node scripts/testnet-fees.mjs --max 2      # go on only while storage is cheap
node scripts/testnet/accounts.ts --small   # 11 test accounts, test USDC and the view key
node scripts/testnet/vault.ts              # the vault, its first deposit and the first investment
node scripts/testnet/spp.ts                # the six SPP contracts, then 24 checks on the network
node scripts/testnet/extend.ts             # 180 days for every contract
```

- The Stellar CLI keeps the accounts as identities named `pp-…`. The view key
  goes to `~/.config/privatepay/keys`. Neither is ever printed or written to the
  repository.
- Each script can run again: it reuses what already exists. A script that
  stops on `Request timeout` met a busy public RPC: run it again.
- `--small` buys 350 test USDC on the testnet exchange, paid with the test XLM
  that Friendbot gives each account: enough for the cycle and the tests of
  step 6. Without it, the script buys the 1,150 that the recorded deployment
  holds, which the thin testnet market may not have. If a purchase fails, wait
  for the market to refill and run the script again.

To keep all of it away from identities and wallets you already have, set
`STELLAR_CONFIG_HOME`, `PP_KEYS_DIR` and `PP_WALLETS_DIR` to new folders before
the first script, in every terminal you use.

## 4. Event archive

Stellar RPC keeps 7 days of events. After that, a new wallet can only read the
pool from a bootnode that was running all along, so start one within the first
week if you want to keep the deployment. To run the cycle today, skip this step.

```bash
docker run -d --name pp-bootnode-db -e POSTGRES_PASSWORD=local \
  -p 127.0.0.1:55499:5432 -v pp-bootnode:/var/lib/postgresql/data docker.io/library/postgres:17-alpine
BOOTNODE_DEPLOYMENT=$PP_DEPLOYMENT_DIR/deployments.json \
DATABASE_URL=postgres://postgres:local@127.0.0.1:55499/postgres \
BOOTNODE_UPSTREAM_RPC_URL=https://soroban-testnet.stellar.org \
BOOTNODE_DEV=true BOOTNODE_INSECURE_HTTP=true BOOTNODE_BIND=127.0.0.1:18099 $SPP_HOME/bin/bootnode
```

Leave it running and, in the terminal of the next steps,
`export PP_BOOTNODE_URL=http://127.0.0.1:18099`.

## 5. Open and admit the wallets

```bash
node scripts/testnet/members.ts --accept-disclaimer
```

It creates the private wallets of two test companies, registers their public
keys and adds them to the pool's allowlist. It also opens a wallet for a third
account that is not admitted, for the tests in step 6.

## 6. Run the cycle

```bash
node scripts/testnet/full-run.ts            # about 15 minutes: 15 steps, recorded and compared with the model
node scripts/testnet/failures.ts --record   # about 4 minutes: what must be refused
npm run reconcile                           # the invariants on your contracts
npx vitest run tests/deployment.test.ts     # your configuration against the schema
```

Each one writes a record to `evidence/`, as JSON with a Markdown summary, and
exits 1 if anything differs from what the accounting model expects. Run them in
this order: `full-run.ts` also keeps one of its pool deposits and one of its
private payments in your deployment folder (`transact.json`), and the refusals
replay them with changes.

If `full-run.ts` stops halfway, the record of the steps already done is kept.
Go on with `--resume <file>`. If the step that stopped did reach the network,
add `--sent <hash>` so it is not sent twice.

## When something fails

| Message | What it means |
|---|---|
| `TxInsufficientFee`, or a cost far above 1 XLM | Testnet storage is expensive at the moment. `node scripts/testnet-fees.mjs` shows the multiplier |
| `error: spp onboard …` | The SPP tool did not finish opening a wallet. Run `members.ts` again: it skips what is done |
| `no transact.json in the deployment` | The refusals need a full cycle first: run `full-run.ts` |
| `ASP membership sync required` | The account was not admitted to the pool: step 5 |
| `reads spanned ledgers …` | Not an error. The script reads again until every value comes from the same ledger |
| A contract or an entry is archived | More than 180 days passed, or 7 without step 3's `extend.ts`. The next transaction that touches it pays to restore it |
