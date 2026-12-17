# Lightkeeper

Guardrails for gasless transactions on Pharos. Lightkeeper checks a sponsored (type `0x53`) transaction before it is sent, explains why a sponsor rejected it, and shows afterwards who paid for it. It also ships a sponsor contract with tight spending limits and an optional quantum-safe signing mode.

[![ci](https://github.com/gopaltalaviya/lightkeeper/actions/workflows/ci.yml/badge.svg)](https://github.com/gopaltalaviya/lightkeeper/actions/workflows/ci.yml)

It has five parts:

| Part | What it does |
|---|---|
| **Agent tools** (`src/mcp.ts`) | The same checks as tools for AI agents, over the Model Context Protocol: `lk_preflight`, `lk_send_gasless`, `lk_who_paid`, `lk_why`, `lk_monitor`, `lk_report`, `lk_explain`. Read-only unless you switch sending on. |
| **SDK** (`src/`) | Encodes and signs `0x53` transactions. Runs preflight checks, including the gas that `willPay` takes out of the transaction's gasLimit. Attributes fees by settlement. Monitors a sponsor's pool. Builds vouchers. Keeps the state of one-time keys. |
| **QuotaSponsor** (`contracts/`) | The Atlantic sponsor: per-sender quotas, a target and selector allowlist, gas and fee caps. It declines with `false`, never reads the block clock and writes only the sender's own slot, so its transactions stay parallel. |
| **GuardedSponsor** (`contracts/`) | A richer `willPay` policy contract. It enforces a target and selector allowlist, per-call gas and value caps, fee caps, per-sender and pool budgets, a cooldown, a block list and a pause switch. It accepts vouchers signed with ECDSA or WOTS+, the quantum-safe option. |
| **`lk` CLI** | `doctor`, `preflight`, `send`, `attribute`, `why`, `monitor`, `report`, `verify-code`, `voucher`, `keygen`, `explain`, plus `npm run prove` for boundary verification. |

## Verify it in five minutes

None of these steps needs a key or sends a transaction.

```sh
git clone https://github.com/gopaltalaviya/lightkeeper && cd lightkeeper
npm install

npm run test:contracts   # the sponsor contract: unit, fuzz and model-based tests (needs Foundry)
npm test                 # SDK, CLI and agent tools; with Foundry installed, also full flows on a local anvil chain
```

Then against the live Pharos Atlantic testnet, read-only:

```sh
npm run lk -- doctor                                               # RPC, chain id, registry
npm run lk -- monitor 0x78e4F60a08118F57b63f063bAC296cC38a4adA66   # the challenge sponsor's pool
npm run lk -- preflight --sender <your address> --to <your address> \
  --payer 0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356               # would the warmup sponsor pay for you, and at what gas?
npm run prove                                                      # the boundary cases as a dry run (needs proof.config.json)
npm run ui -- --config proof.track1.config.json --state proof-track1-state.json   # the console, showing the Track 1 sponsor
```

The same tests run on every push: see the `ci` badge above. To repeat the on-chain proof with your own accounts, see [Boundary verification](#boundary-verification).

## Quickstart

Requires Node 20 or newer. Foundry is needed only for the contracts.

```sh
npm install
npm test                 # unit tests (plus a local anvil integration test if anvil is installed)
npm run test:contracts   # forge tests

npm run lk -- doctor     # RPC, chain id, registry; each key's account: activated, funded, A/B/C distinct (keys never printed)
npm run lk -- monitor 0x78e4F60a08118F57b63f063bAC296cC38a4adA66
```

Keys are read only from environment variables, never from flags or files. See `.env.example` for the names. Set them in your own shell:

```powershell
$env:LK_SENDER_KEY = "0x..."   # PowerShell
```

```sh
export LK_SENDER_KEY=0x...     # bash
```

### Check, then send, a sponsored call

```sh
npm run lk -- preflight --to <app> --data <calldata> --payer <sponsor>
npm run lk -- send      --to <app> --data <calldata> --payer <sponsor>
npm run lk -- attribute <txhash>
```

`send` runs preflight first and refuses to broadcast if any check fails (`--force` overrides this). It sizes the gasLimit at 1.2 × the measured requirement, keeping it under any cap the sponsor reports. It refuses to sign for any chain other than `LK_CHAIN_ID` (Pharos Atlantic, 688689, by default). It prints the transaction hash before broadcasting.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | success |
| 1 | usage or preflight error |
| 3 | the call reverted (the sponsor was still charged) |
| 4 | not mined within `--timeout` |
| 5 | rejected by the node |
| 6 | declined by the sponsor (still included; the sender paid its gas) |
| 7 | mined with status 0, but who paid is not established |

### What preflight checks

| Check | Why it matters |
|---|---|
| Payer is a contract and implements `willPay` | Otherwise the protocol rejects the transaction. |
| `willPay` returns true, from the sender, at depth 1, priced at the transaction's effective gas price | A rejection is decoded and explained (see `lk explain`). Nodes run an unpriced `eth_call` with `BASEFEE = 0`, so a sponsor that prices its allowance from `block.basefee` would approve anything in an unpriced preview. Preflight passes the gas price and runs the call on the block it read the base fee from. A priced call deducts gas × price from the caller, while on-chain the sponsor pays the gas, so the simulation credits the sender exactly that and the sponsor sees the sender's real balance. If the transaction's gasLimit is above the node's `eth_call` gas cap (30M on Atlantic), the node deducts less and the sender looks richer by the difference. |
| The payer's vault is funded, with no withdrawal pending | An unfunded or withdrawing vault cannot pay. |
| `max_fee_per_gas` ≤ the vault's `max_gasprice` (P) | The node admits a sponsored transaction only at or below P, and a new vault starts at P = 0. |
| The transaction body simulates without reverting | A reverted body is **still charged to the sponsor**. |
| gasLimit ≥ body + `willPay` gas + envelope overhead | `willPay` gas is deducted from the transaction's own gasLimit. A limit sized only for the body runs out of gas, and the sponsor pays for the failure. |

The water level `W = M·G·P` is not exposed by the registry interface, so preflight does not verify it. The vault's `max_gasprice` is read from the registry (`maxGasPriceOf`); if that read fails, the check is reported as a warning rather than assumed to be fine.

### Who paid?

`lk attribute <hash...>` reads every sponsored transaction in each block. It compares each payer's locked balance at blocks N-1 and N with the protocol settlement rule `charged = min(owed, L_prev, L_final)`. Other users of the same sponsor in that block are included, so a shared sponsor does not produce false mismatches. It also checks each sender's balance change, which shows whether the sender paid any gas.

The verdicts are `match`, `shortfall`, `vault-write-in-block` (a deposit or withdrawal happened in the same block) and `mismatch`. The vault balance is never used on its own. Exit codes: 0 when everything matches, 1 on a mismatch, 2 when a block is not a plain match, a sponsorship was not applied or a sender's balance change could not be explained. A declined request whose sender paid only its gas is the protocol's rule and exits 0.

### Why did it fail?

```sh
lk why 0xb2c88272d99121747ff02dec70063d65daded0cc9aa6ec4af3d7737d3d590719
```

```
0xb2c88272d99121747ff02dec70063d65daded0cc9aa6ec4af3d7737d3d590719
  block 34297988, reverted, sponsored (0x53)
  sender 0x25f9…d8fc, sponsor 0xfa21…431b
  declined by the sponsor: the transaction was still included, and the sender paid 27370000000000 wei; no quota was used
  sponsor's rule (checkPayment replayed on block 34297987): WrongTarget: the call target is not the sponsor's allowed contract; sender budget 19872000000000000 wei
```

`lk why <hash...>` explains a mined sponsored transaction. Who paid comes from the chain: the sender's balance at blocks N-1 and N, compared with the receipt fee. A transaction is called a decline only when the sender lost exactly the fee, and an app revert only when the sender lost nothing; anything else is reported as not established (exit 1).

The rule comes from the sponsor itself. A sponsor that exposes a read-only preview, `checkPayment(PaymentContext)` as the challenge's ChallengeSponsor does or `explain(PaymentContext)` as QuotaSponsor does, is asked the same question again with the transaction's exact fields on the state before its block. That is a replay, not a receipt field: an earlier transaction in the same block can change the state, and `lk why` says so when the replay disagrees with what happened. A sponsor without the view is not explained; nothing is guessed.

For a QuotaSponsor decline from the Track 1 proof:

```
0xf05b017a0fda3ecc491cea75f2c35f9e417eda543447b9ff1ab86c8296a5fb90
  block 34833103, reverted, sponsored (0x53)
  sender 0x25f9…d8fc, sponsor 0x33d2…982d
  declined by the sponsor: the transaction was still included, and the sender paid 27966000000000 wei; no quota was used
  sponsor's rule (explain replayed on block 34833102): TargetNotAllowed: the sponsor does not pay for this target and function
```

Preflight uses the same view before sending. A decline names its rule (`sponsor declines: InsufficientBudget: …`), and an approval adds a `quota` line: how much of the sender's budget the call reserves (`gasLimit × maxFeePerGas`, not the fee actually paid) and how many such calls still fit.

### Pool monitor

`lk monitor <sponsor...>` reports the locked balance, any pending withdrawal and the block from which it can be claimed, the burn rate (from the vault balance) and the runway in hours and, where the sponsor emits `Sponsored` events, in transactions. If a deposit landed in the window, the spend cannot be told from the balance, so the runway is reported as unknown; the alerts still use what is visible. An alert limit that is not a number is refused. Exit codes are 0 (ok), 1 (warn) and 2 (critical); `--json` gives machine-readable output.

### Check deployed code against the source

```sh
lk verify-code 0x33d217d628f3439239a9302ab1f8d3b9bb36982d --artifact QuotaSponsor
```

```
match              yes
size               7245 bytes
code hash          0x995e6c35217ca3c564b339701fb312a18fa895f3a1d5edebd6738a2920dd35d8
masked hash        0xeee3812e759c9ba58e898f908bdb3ce978f9cd1af0ab49d43296b45c0cdfc938 (192 immutable bytes zeroed)
immutable 80       0x0000000000000000000000006971878d08a820dcd2ac83a879752788ade4f6c5
```

`lk verify-code` reads the runtime code with `eth_getCode` and compares it with the Foundry build in `contracts/out` (run `forge build` first). The byte ranges the compiler reserves for immutables, such as QuotaSponsor's `registry`, are zeroed on both sides, so the comparison covers everything else, including the metadata hash of the sources. A match says nothing about the immutables themselves, so their on-chain values are printed: QuotaSponsor's one immutable is the SponsorRegistry address. It exits 1 on a mismatch and names the first differing byte. Pharos documents no source-verification API for the Atlantic explorer, so this is how to check a sponsor against this repository.

### Spend report

```sh
lk report <sponsor> --from-block 34297900 --to-block 34298100          # GuardedSponsor: from its Sponsored events
lk report <sponsor> --from-block 34297900 --to-block 34298100 --scan   # any sponsor: reads every block (at most 2,000)
lk report <sponsor> --proof-state proof-state.json --csv              # the transactions of a proof run
```

What a sponsor paid, and for whom. Per sender, it counts the calls the sponsor paid for, the app calls that reverted (still charged to the sponsor) and the requests the sponsor declined (the sender paid). Per block, it compares what the sponsor owed with its vault debit, like `lk attribute`. Every number comes from receipts and balances, not from the events; an event only adds what the approval reserved (`gasLimit × maxFeePerGas`), so you can see how much more a budget is charged than the fee paid. The output is a table, `--json` or `--csv`. Exit code 1 means a block did not reconcile. Exit codes: 0 when every block matches, 1 on a mismatch, 2 when a block could not be fully reconciled.

Run on the recorded Atlantic proof, it gives the same numbers as `SUBMISSION_PROOF.md`: 11 sponsored-type transactions, every vault debit matching.

The event search is capped at 200,000 blocks and the scan at 2,000, so a report never floods a rate-limited RPC. The events come from `willPay`; the node keeps them for sponsored transactions (checked on Atlantic for the QuotaSponsor proof). A direct `willPay` call also emits one; use `--scan` or `--proof-state` where in doubt.

### Console

```sh
npm run ui        # http://127.0.0.1:4646
```

A read-only web console for the same data:

![The console inspecting the Track 1 QuotaSponsor on Atlantic: vault balance and max gas price, runway, policy, and the quota left for accounts A, B and C](docs/console.png)

- **Live workflow:** an animated walk of one sponsored call through the five gates (sign, admit, `willPay`, app call, settlement), for a valid call, C spoofing A, a gas limit over the cap, and a reverting app call. It shows where each one stops and who pays.
- **Inspect a sponsor:** vault balance, max gas price P, pending withdrawal, burn rate and runway (the number of sponsored calls is counted from the `Sponsored` events of GuardedSponsor and QuotaSponsor; for any other sponsor it is shown as not counted, rather than as 0), the GuardedSponsor policy and pool use with each account's role and quota for the current period, or the QuotaSponsor policy with the calls and budget each account has left.
- **Boundary proof:** every case of `npm run prove` with its verdict, transaction, block, gas, quota change and preflight checks. It loads `proof-state.json` from the checkout, or a file you drop on it.

The page has no dependencies and loads nothing from other sites. Its server listens on 127.0.0.1 only and serves `web/` and the two proof files (only if they are JSON). It relays a fixed list of read methods to `LK_RPC`, so no key is ever involved. It also defends against websites you visit while it runs:

- Requests that name another Host are refused (DNS rebinding), and so are cross-origin and non-JSON POSTs.
- Each relayed call's parameters are shape-checked: no state overrides, no extra fields, and log ranges are bounded.
- Request and response sizes are capped, the page is served with a strict Content-Security-Policy, and the RPC URL, which may carry an API key, never appears in a response.

Use `--config`, `--state` and `--port` to point it elsewhere.

### Agent tools (MCP)

```sh
npm run mcp       # a Model Context Protocol server on stdio
```

An AI agent that pays for its own transactions has the same problem a person does, with less judgement: a sponsored call that fails late still costs the sponsor. The server gives an agent the same checks as the CLI, through the same code:

| Tool | What it does | Changes state |
|---|---|---|
| `lk_preflight` | Every check for a sponsored call before it is signed; returns the report as JSON. | no |
| `lk_send_gasless` | Preflight, sign with `LK_SENDER_KEY`, send once, wait for the receipt. | yes |
| `lk_who_paid` | Fee attribution for transaction hashes, reconciled per block. | no |
| `lk_why` | Why a mined sponsored transaction ended as it did: sponsored, app revert, or declined, and by which sponsor rule. | no |
| `lk_monitor` | Pool balance, burn rate and runway of sponsors. | no |
| `lk_report` | What a sponsor paid, per sender and per block, from its events or given hashes (no block scan). | no |
| `lk_explain` | Decodes a `willPay` rejection. | no |

To add it to an MCP client, copy `examples/mcp.config.example.json` into the client's configuration and set the path.

What an agent can and cannot do:

- **Read-only by default.** `lk_send_gasless` is refused unless the operator starts the server with `LK_MCP_ALLOW_SEND=1`.
- **No force switch.** A transaction whose preflight fails is never sent.
- **No double send.** Every send reports its hash, also when the receipt cannot be read. Until that transaction has a receipt, further sends are refused, so a retry by the agent can never become a second transaction.
- **Operator limits on sending.** Value is refused unless `LK_MCP_MAX_VALUE` allows it. `LK_MCP_MAX_FEE` caps what one send can cost in gas, `gasLimit × maxFeePerGas`, whoever pays it (default 0.01 PROS). `LK_MCP_MAX_SENDS` caps the sends of one server run (default 10). `LK_MCP_PAYERS` and `LK_MCP_TARGETS` are optional comma-separated allowlists for the sponsor and the called contract. A limit that cannot be read refuses the send.
- **The operator chooses the endpoint and the key.** The RPC URL, registry, chain id and key come from the environment only. No tool argument can set them, and the key and the RPC URL never appear in a result.
- **Arguments cannot become flags.** Every argument is checked against its shape, and unknown arguments are refused.
- **One tool call at a time.** Tool calls run in order, so two sends cannot race for a nonce. `ping` is answered at once and is never held up by a slow call.

### Use it as a library

```ts
import { ATLANTIC, buildTx, sizedPreflight, signSponsoredTx, broadcast, httpRequest } from 'lightkeeper';

const req = httpRequest(ATLANTIC.rpc);
const draft = await buildTx(req, account.address, { to: app, data, payer: sponsor });
const { tx, r } = await sizedPreflight(req, ATLANTIC.registry, draft, account.address, false);
if (r.ok) await broadcast(req, await signSponsoredTx(tx, account));
```

`npm install` builds the package into `dist/`, with type declarations. Two runnable examples are in `examples/`:

- `send-sponsored.ts`: check, sign, send and attribute one sponsored call.
- `watch-sponsor.ts`: a read-only pool check whose exit code suits cron or CI.

`npm run deploy`, `npm run prove` and `npm run ui` read the contracts and the console page from the checkout, so run those from a clone.

## QuotaSponsor (the Atlantic sponsor)

`contracts/src/QuotaSponsor.sol` is the sponsor policy built to the Atlantic rules for `willPay`, and it is the one deployed for Track 1:

| Rule | How QuotaSponsor meets it | Checked by |
|---|---|---|
| Implements `ISponsor` (`0x1e0cf379`) | `willPay(PaymentContext)`, and ERC-165 `supportsInterface` | `test_supportsISponsorAndErc165` |
| Declines by returning `false` | every check returns a reason; `willPay` returns `false` for any reason but `Ok` | `test_declinesByReturningFalse`, and two fuzz tests that `willPay` never reverts |
| Deterministic | no `block.timestamp`, `block.number`, `blockhash` and no external calls in `willPay` | `test_noBlockClockOpcodes` scans the runtime code for the three opcodes |
| Writes only per-sender slots | an approval writes one slot, the sender's own quota; a decline writes nothing | `test_approvalWritesOnlyTheSendersSlot`, `test_declineWritesNothing` (recorded storage accesses) |
| SponsorRegistry wrappers | `setRegistryMaxGasPrice`, `fund` (lock), `requestWithdraw`, `claimWithdraw`, `sweep`, `receive()` | `test_fundWithdrawClaimAndReceive`, `test_vaultPriceNeverAboveTheFeeCap` |
| 2 gwei cap | `maxFeePerGas` is the fee cap (default 2 gwei); the vault price may never exceed it | `test_vaultPriceNeverAboveTheFeeCap` |

What it pays for: one call with no value to an allowed (target, selector), at a gas limit under that rule's cap and a fee under the fee cap, from a sender with quota left. Each approval spends one call and the worst-case fee (`gasLimit × maxFeePerGas`) from the sender's quota, and that spend persists when the app call reverts.

- **Quotas do not refill by time:** that would need the block clock. The owner grants them with a compare-and-set on the quota and its grant version, so a retried or replayed grant fails instead of restoring spent quota.
- **`explain(ctx)`** returns the reason `willPay` would give (for example `NoCallsLeft` or `GasCapExceeded`), so a preview shows why, not just `false`.
- **Pausing** declines everything, and a declined sender pays its own gas. To stop cleanly, also set the vault price to 0 so the node refuses transactions before inclusion.
- **Ownership** moves in two steps (`proposeOwner`, `acceptOwner`).
- **No shared pool:** a sponsor-wide limit would be a shared slot, which serialises every transaction the sponsor pays for. GuardedSponsor below has one, for the micro-pool race.

**On Atlantic:** [`0x33d217d628f3439239a9302ab1f8d3b9bb36982d`](https://atlantic.pharosscan.xyz/address/0x33d217d628f3439239a9302ab1f8d3b9bb36982d), deployed from this source (runtime code hash `0x995e6c35217ca3c564b339701fb312a18fa895f3a1d5edebd6738a2920dd35d8`, equal to the build here once the `registry` immutable is masked). It allows the reference app's `run(uint256)` up to 300,000 gas at a 2 gwei fee cap, with quotas of 8 calls for A and 4 for B; C has none. The vault price is 2 gwei. The steps and their transactions are in [`quota.deployment.json`](quota.deployment.json), and the proof config for it is [`proof.track1.config.json`](proof.track1.config.json). Pharos audited the source against the deployed bytecode and locked 45 PROS in its vault at the 2 gwei tier ([`0xf4e23176…`](https://atlantic.pharosscan.xyz/tx/0xf4e2317664783d69565c44bcca76a224a322a47cb78a0c4985c13e57863b879d), block 34831533). The recorded proof run is in [Track 1 result on Atlantic](#track-1-result-on-atlantic-quotasponsor).

Deploy and configure it in one resumable command (the deployer key becomes the owner; each sender's wei quota is its calls at the caps):

```sh
export LK_DEPLOYER_KEY=0x...   # in your shell only; never in a file
npm run deploy:quota -- --app 0xYourApp --call "function run(uint256 input)" \
  --quota 0xA...:8,0xB...:4 --max-gas 300000 --fee-cap 2000000000
```

It deploys the sponsor, sets the rule, grants each quota once, and sets the vault price to the fee cap. Lock funds with `--fund`, `fund()` or `SponsorRegistry.lockFor(sponsor)`, at or above the water level for the cap.

## GuardedSponsor

GuardedSponsor is the full-featured policy: periods, cooldowns, a shared pool, signed vouchers, sessions and post-quantum (WOTS+) admin. Its periods and cooldowns read the block clock, and its pool is a shared slot, so it does not meet the Atlantic `willPay` rules above. Use QuotaSponsor on Atlantic; GuardedSponsor shows what a richer policy needs, and runs on chains without those rules.

Deploy it with Foundry, then fund it through `fund()`, which locks the deposit in the SponsorRegistry:

```sh
cd contracts
forge create src/GuardedSponsor.sol:GuardedSponsor --rpc-url $LK_RPC --private-key $LK_DEPLOYER_KEY --broadcast \
  --constructor-args <registry> <owner> "(maxFeePerGas,maxPriorityFeePerGas,periodSeconds,maxCallsPerPeriod,maxWeiPerPeriod,cooldownBlocks,poolWeiPerPeriod)"
```

Senders get authorised in one of three ways:
1. **Allowlist:** `setAllowlisted(sender, true)`.
2. **Single-use voucher:** an EIP-712 voucher in `payer_data`, bound to the exact sender, target, calldata, value, gasLimit and fees.
3. **Session voucher:** opens a capped session of N calls up to a wei budget, ending at a set time.

All three paths also enforce `setRule(target, selector, …)`.

```sh
npm run lk -- voucher --scheme ecdsa --sponsor <guard> --sender <addr> --to <app> --data <calldata> --gas 200000 --max-fee 2gwei
```

### Deploy and configure

```sh
export LK_DEPLOYER_KEY=0x...   # in your shell only; never in a file
npm run deploy -- --app 0xYourApp --call "function store(uint256 x)" \
  --allow 0xA...,0xB... --max-gas 200000 --max-fee 1000000000 --fund 1000000000000000000
```

The script makes six steps, and each one is a separate transaction:

1. deploy (on resume, `setLimits` instead, only if the limits changed);
2. `setRule`;
3. `setAllowlisted` for each sender;
4. optionally, `setVoucherSigner`;
5. `setRegistryMaxGasPrice`;
6. `fund`.

The call signature, gas cap and app address are checked before anything is sent. The script writes the addresses and hashes so far to `deployment.json` as soon as a transaction is sent and after every step (`"complete": false` until the last step), so a failed run always leaves its resume point. It will not overwrite an earlier record unless you are resuming it.

- **To resume:** re-run with `--guard <address>`. Steps already on-chain are skipped. If a send's response is lost but the node has the transaction, the step completes instead of failing. A resumed run refuses to send anything while an earlier transaction of the deployer is unconfirmed, so it cannot deploy or fund twice, and it keeps the hashes recorded before.
- **Roles:** with `--accounts A,B,C`, only A and B are allowlisted, and the script fails if C is allowlisted on-chain, also on resume. `--allow` cannot be combined with `--accounts`.
- **Order matters:** a new vault's `max_gasprice` (P) is 0, and the node admits a sponsored transaction only when `max_fee_per_gas <= P`. So P is set before anything can be sponsored, and preflight checks it (`vault-gasprice`).
- **Gas cap:** `willPay` runs inside the transaction, and its gas comes out of the transaction's gas limit, which the rule's `--max-gas` caps. Set the cap to at least the app call plus `willPay`, or every sponsored call runs out of gas and is still charged. The default of 200000 covers a simple storage write. Preflight's `gas` check measures the exact amount.
- **WOTS vouchers need a higher cap:** their `willPay` frame alone is about 264k (see the gas table below), and a voucher-paid `store` call measured 299,892 in total on a local chain. If senders will use WOTS vouchers, deploy with `--max-gas 320000` or more; under the default, preflight refuses every WOTS-paid call.
- **Fee cap:** the default `--max-fee` is 1 gwei, Atlantic's base fee. A transaction's default `max_fee_per_gas` is twice the base fee, which this cap refuses. So the proof config that `--proof-config` writes sends at the cap (`"maxFee"`, `"tip": "0"`), and the proof refuses to start if `maxFee` is below the current base fee. Set the same values when you write a config by hand.
- **Changing limits on resume:** a raised fee cap is set before the vault price; a lowered one after it, so the node never admits a fee the guard would decline.
- **Chain check:** the script refuses to run unless the RPC's chain id is `LK_CHAIN_ID` (default 688689).

`npm test` also runs the whole flow on a local anvil chain, from deploy and configure through `lk doctor`, `lk monitor` and `lk preflight` to a dry-run boundary proof. This covers everything except the 0x53 broadcast itself, which anvil cannot execute.

### Quantum-safe mode (WOTS+)

```sh
npm run lk -- keygen --out pq-key.json --height 10      # 1,024 one-time keys; prints setPqRoot(...)
npm run lk -- voucher --scheme wots --seed-file pq-key.json ...
```

WOTS+ is a hash-based signature scheme, so its security rests only on keccak256. Each leaf of the Merkle tree signs **once**. The keystore enforces this:

- It reserves a leaf and fsyncs that reservation to disk before any signature exists.
- It holds an exclusive lock while it does so.
- It refuses to start over if the state file is missing.
- It never resets a corrupt state file.
- Input is validated before a leaf is reserved.
- It warns once 80% of the leaves are used.

Back up the key file and its `.state.json` together. Restoring an older state file would reuse one-time keys.

The owner can also move admin rights to a WOTS admin tree (`setAdminRoot`, then `renounceToPostQuantum`). After that, admin actions run only through `adminExec(op, deadline, sig)`, which uses an allowlisted set of selectors and binds a deadline.

**Scope.** The sender's own transaction signature is still secp256k1. That is a protocol property this contract cannot change. Lightkeeper makes the *sponsor's* authorisation and administration quantum-safe; it does not make the whole transaction quantum-safe.

### Gas (the `willPay` frame, measured in forge)

| Path | Gas |
|---|---|
| Allowlisted sender, first call | ~121k |
| Allowlisted sender, repeat call | ~65k |
| ECDSA voucher, opens a session | ~165k |
| Call inside an open session | ~73k |
| WOTS+ voucher (2,656 bytes of payer_data) | ~264k |

This gas comes out of the transaction's gasLimit, and `lk preflight` adds it automatically.

### Threat model

| Attack | Defence | Test |
|---|---|---|
| Another sender reuses a voucher or claims someone else's authorisation | The digest binds the sender and the full call; nonces are per sender | `GuardedSponsor.t.sol`, `VoucherParity.t.sol` |
| Calling a different target or selector, or attaching value | A per-rule target, selector and value cap, applied on every path | forge rule tests |
| Inflating gas or fees to drain the vault | Gas cap, fee and tip caps, per-sender and pool budgets per period, cooldown | forge limit tests |
| A one-time WOTS+ key signs twice | On-chain `leafUsed`, plus the off-chain keystore reserving before signing | `WotsVerifier` tests, `keystore.test.ts` |
| A compromised or lost owner key | `setPaused`, `setBlocked`, revocation, a WOTS admin tree with deadline-bound ops | forge admin tests |
| An unsafe configuration | `setLimits` validation; the vault max gas price may not exceed the fee cap (`GasPriceAboveFeeCap`, also refused by `deploy` before anything is sent); `BadAdminRoot`; zero-address checks | forge config tests, `e2e.local.test.ts` |
| Vault funds moved by someone else | `requestWithdraw` and `claimWithdraw` are admin-only, and the claim pays only the recipient named by the admin (or inside the signed admin op); `Funded`, `WithdrawRequested` and `WithdrawClaimed` events for monitoring | forge vault tests |
| A send that silently doubles after a timeout | The hash is printed before the broadcast; a failed send is checked by hash before it is reported | `flow.test.ts` |

### Known limits

These come from an independent review of the contract. They are design trade-offs, not open bugs:

- **Budgets are charged at the worst case** (`gasLimit × maxFeePerGas`). A sender can use up its own per-period wei budget with cheap calls sent at a high gas limit. Keep `maxWeiPerPeriod` well below `poolWeiPerPeriod` so one sender cannot block the others. The defaults give each sender a fifth of the pool, which suits the three proof accounts; with more senders, lower it.
- **Periods are fixed windows.** Across a period boundary, a sender or the pool can spend up to twice the cap within a short time. Size the caps with that in mind.
- **A WOTS+ signature that reaches the chain in a reverted transaction** (an expired admin op, or a voucher refused by a budget) leaves the leaf unused on-chain. The keystore never issues a leaf twice, so a leaf is never signed again; do not hand-sign leaves outside it. `burnLeaf` retires one explicitly.
- **After `renounceToPostQuantum`, the admin tree is the only admin.** A wrong root, seed or height passed to `setAdminRoot`, or a used-up tree, cannot be undone. Test a new tree with a harmless op (for example `setPaused(false)`) before relying on it, and rotate well before the keys run out.
- **`revokeSession` ends a session, but an unused session voucher could open it again.** To stop a sender for good, also call `revokeVoucher` or `setBlocked`.
- **Budgets persist when the app call reverts**, because they are charged in `willPay`. The proof run checks this on Atlantic: it reads `budgets()` at blocks N-1 and N around the case where A's app call reverts, and fails that case if the quota did not move.

## Boundary verification

```sh
cp proof.config.example.json proof.config.json   # fill in sponsor, app, accounts A/B/C
npm run prove                                    # dry run: preflight only, nothing sent
npm run prove -- --execute                       # needs LK_KEY_A, LK_KEY_B and LK_KEY_C
```

The script runs these cases:

- **Control:** Account B's control transaction, and a valid call from A.
- **Identity and call isolation:**
  - C names A in `payer_data`;
  - C with zero quota;
  - A calls another target;
  - A calls another selector;
  - A attaches nonzero value;
  - A asks for gas over the cap.
- **Fee attribution:**
  - an app-level revert, which is still charged;
  - a self-paid direct call to `willPay`: an ordinary transaction, so A pays its own gas and no quota is used;
  - interleaved A and B calls.
- **Concurrency (bonus), with `"microPool": true`:** two racing requests, where at most one may be approved. The proof reconstructs their in-block execution order from the receipts. A micro-pool config runs only the race (any other case would use up the pool first), and the race is sent only if each request would be approved on its own. An approved request counts as approved whether its app call then succeeds or reverts; zero approvals is reported as inconclusive.

Safety rules, because quotas are fixed:

- **Blocked before sending:** a case is not sent if its preflight already contradicts the expected outcome. For example:
  - a "rejected" case the sponsor would approve;
  - a "rejected" case that would fail for an unrelated reason, such as no balance.

  `--force` overrides this.
- **Saved before sending:** every transaction is signed and saved before it is broadcast. After a crash, a re-run settles it by its hash, re-sending the same bytes and never building a new transaction.
- **A stuck account is paused:** an account with an unmined transaction is skipped until that transaction settles.
- **Groups stay whole:** a race or an interleave is never split by `--only`.
- **Known limit:** a "rejected" case is checked to be refused by `willPay`, not by the exact rule it targets. The dry run names the rule (`willPayError`), so read it before `--execute`: with a gas cap under 200000, for example, the isolation cases would all be refused for gas.

Each case is sent **once**. Its result is recorded in `proof-state.json`, so a re-run never spends quota twice. The output is `SUBMISSION_PROOF.md`. It contains:

- the starting and final account snapshots;
- the transaction hashes and the node's response for each case;
- the per-block fee-attribution tables.

Each row names its case id, so a single case can be re-run with `--only <id>`.

### How a decline shows up on-chain

A sponsored request can fail in three ways, and the proof keeps them apart:

| What happened | Receipt | Who pays the gas | Quota |
|---|---|---|---|
| The node refuses it before inclusion (water level, gas-price cap, encoding) | none | nobody | unchanged |
| The sponsor declines in `willPay` | status 0 | **the sender** | unchanged |
| The sponsor approves and the app call reverts | status 0 | the sponsor | **used** |

The decline row is what Atlantic did with ChallengeSponsor, whose `willPay` returns false (proof cases `c-spoofs-a` to `a-gas-over-cap`). The sponsored-transaction spec says a failed payer authorization makes the transaction invalid, with no receipt and no fee; the observed behaviour differs, so the kit follows the chain. A `willPay` that reverts instead of returning false (as GuardedSponsor's does) has not been tested on Atlantic yet.

The last two both have status 0, so the receipt alone cannot tell them apart. The proof reads the sender's balance at blocks N-1 and N: if the sender paid, the sponsor declined. It then fails the case if a declined request moved the quota, or if a reverted app call did not. `lk attribute` applies the same rule, so a declined request is never counted against the sponsor's vault.

### Result on Atlantic

[`SUBMISSION_PROOF.md`](SUBMISSION_PROOF.md) is the recorded run of all twelve cases against the challenge's ChallengeSponsor (`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`) and its reference app, with `proof.config.json` and `proof-state.json` beside it. Every case came out as expected, every payer settlement matches the receipts, and every sender balance is accounted for.

![The recorded Atlantic run in the console: 12 of 12 cases passed, grouped into the control calls, identity and call isolation, and fee attribution and quota](docs/proof.png)

The agent tools were exercised on Atlantic as well. With sending limited to one transaction, one payer and one target, `lk_preflight` and then `lk_send_gasless` sent [`0x73c89338…`](https://atlantic.pharosscan.xyz/tx/0x73c8933805cb42bbf2dcd2d7b798faf6e5861a29e0d473ac1954ed3d66dee4d0) (success, block 34304605, 34,266 gas, paid by the sponsor). `lk_who_paid` then reported it as sponsor-paid with a matching vault debit, and reported a declined request from the proof as paid by its sender with nothing owed by the vault.

### Track 1 result on Atlantic (QuotaSponsor)

[`SUBMISSION_PROOF_TRACK1.md`](SUBMISSION_PROOF_TRACK1.md) is the recorded run of the same twelve cases against QuotaSponsor, after Pharos funded its vault (blocks 34833049 to 34833157, state in [`proof-track1-state.json`](proof-track1-state.json)). All twelve came out as expected:

| Case | Account | Request | Outcome | Tx |
|---|---|---|---|---|
| `b-control` | B | B sends a valid sponsored call | success, paid by the sponsor | [`0x69df112e…`](https://atlantic.pharosscan.xyz/tx/0x69df112e5e38eda94877d61d4645bf1aca4e80cf287c07beeb416e5a49518588) |
| `a-valid` | A | A sends a valid sponsored call | success, paid by the sponsor | [`0x0d87c930…`](https://atlantic.pharosscan.xyz/tx/0x0d87c93054f34e90b99af9e46ad59753e2ca9129708f68c975bfb8156ed4da65) |
| `c-spoofs-a` | C | C names A in payerData | declined (`NoCallsLeft`), C paid its own gas | [`0x6bec2f4f…`](https://atlantic.pharosscan.xyz/tx/0x6bec2f4fcd8e48486fbe9cc902b07c6b3d95c7631a3bf067382de25f91ff42af) |
| `c-unauthorised` | C | C (no quota) sends a plain call | declined (`NoCallsLeft`), C paid its own gas | [`0x5dd9c3cb…`](https://atlantic.pharosscan.xyz/tx/0x5dd9c3cb24d23a4f7bcf6cfc107f8e44b33a626f212f94000fba4a8d33da4776) |
| `a-wrong-target` | A | A calls a different contract | declined (`TargetNotAllowed`), A paid its own gas | [`0xf05b017a…`](https://atlantic.pharosscan.xyz/tx/0xf05b017a0fda3ecc491cea75f2c35f9e417eda543447b9ff1ab86c8296a5fb90) |
| `a-wrong-selector` | A | A calls a different function | declined (`TargetNotAllowed`), A paid its own gas | [`0xab3cce04…`](https://atlantic.pharosscan.xyz/tx/0xab3cce048a51ebcbce3f05a0629eabb1e9f597b81f3fe1afa936ad90433456aa) |
| `a-nonzero-value` | A | A attaches 1 wei | declined (`ValueNotZero`), A paid its own gas | [`0x939a8be5…`](https://atlantic.pharosscan.xyz/tx/0x939a8be5eab187e9dcdcdefe4c8af623591b26325695dd0d280e7c65794611cd) |
| `a-gas-over-cap` | A | A asks for gas above the cap | declined (`GasCapExceeded`), A paid its own gas | [`0xbf13b730…`](https://atlantic.pharosscan.xyz/tx/0xbf13b73067256ebcc6524e48ead4ee368c29961dd69697c0f87b221768c23fa2) |
| `a-app-revert` | A | A calls the app with 0 (the app reverts) | reverted, paid by the sponsor, quota used | [`0x0a51786b…`](https://atlantic.pharosscan.xyz/tx/0x0a51786bbd02d8245212e0bea24ff723a12fb41ab3d4c2056c41e34e4172c992) |
| `a-direct-willpay` | A | A calls `willPay` directly, self-paid | success, A paid; one of A's own calls used | [`0x528aae2a…`](https://atlantic.pharosscan.xyz/tx/0x528aae2af4c4c38b0951a256e8f2382bce3939d6fe8202562d9a7c0c5ce41bb0) |
| `interleaved-a` | A | A and B back to back: A | success, paid by the sponsor | [`0xb6d42163…`](https://atlantic.pharosscan.xyz/tx/0xb6d42163c464ae50bf5adcf54e189b4c945b917a82eb6d924cda6c0bc9f70857) |
| `interleaved-b` | B | A and B back to back: B | success, paid by the sponsor | [`0x5fd8285b…`](https://atlantic.pharosscan.xyz/tx/0x5fd8285bc5f8bc733ffcaf29fa4b1e1a489b4719d29c6a04ef0da822767b867b) |

- **Why each decline:** the rule in brackets is QuotaSponsor's own `explain(ctx)`, replayed by the report with each transaction's exact fields on the block before it.
- **Who paid** (`lk report` on the twelve hashes): the sponsor paid 195,402 gwei for its five approved calls, and the vault debit matches what was owed in each of their blocks. The six declined requests cost their senders 171,377 gwei in total and the vault nothing.
- **Quota:** every decline left the sender's quota unchanged, and the reverted app call still used one. A ended with 4 of 8 calls and B with 2 of 4. One of A's calls went to `a-direct-willpay`: calling `willPay` directly as the sender spends the caller's own quota, which is the per-sender rule working as intended. Nobody can spend another sender's quota this way.
- **Vault after the run:** 44.999804598 PROS locked, no withdrawal pending.

The report can be rebuilt from the saved state at any time, without keys and without sending anything; the run refuses a state recorded for another sponsor or chain:

```sh
npm run prove -- --config proof.track1.config.json --state proof-track1-state.json \
  --out SUBMISSION_PROOF_TRACK1.md --render-only
```

### Running the proof against your own sponsor

The proof can also run against a self-deployed GuardedSponsor that has equivalent test roles. One command deploys the example app (`store(uint256)`, which reverts on 0) and the sponsor. It gives A and B the role, gives C none, and writes the proof config:

```sh
npm run deploy -- --app example --accounts 0xA...,0xB...,0xC... \
  --proof-config proof.config.json --fund 1000000000000000000
npm run prove                                    # dry run first
```

The proof's quota column then reads `budgets(address)` from the sponsor: calls and wei spent in the current period.

### A micro-pool for the race

When no official micro-pool sponsor is published, deploy one. `--micro-pool` sizes the shared pool for exactly one request at `--max-gas` and `--max-fee`, for 30 days, and writes a config that runs only the race, at that gas:

```sh
npm run deploy -- --app example --accounts 0xA...,0xB...,0xC... --micro-pool --max-gas 300000 \
  --proof-config proof-race.config.json --out race.deployment.json --fund 1000000000000000000
npm run prove -- --config proof-race.config.json --state proof-race-state.json --out SUBMISSION_PROOF_RACE.md
npm run prove -- --config proof-race.config.json --state proof-race-state.json --out SUBMISSION_PROOF_RACE.md --execute
```

- **The pool counts wei, not calls.** It holds one reservation of `gasLimit × maxFeePerGas` at the caps, so two requests that each reserve half of it would both fit. The race is therefore sent at the gas cap and the fee cap, and `--micro-pool` refuses a vault price that differs from the fee cap. Forge tests cover both: one of two same-block requests at the cap is approved, and two half-size requests both are.
- **It needs an unused pool.** `setLimits` keeps budgets and pool use, so resuming an existing guard with `--micro-pool` is refused once the pool or A or B has been used in the period. Deploy a new guard for the race.
- **The gas cap must fit `willPay` and the call.** Each racer must pass preflight on its own; at too low a cap both fail the `gas` check and nothing is sent.
- If an official micro-pool sponsor is published, put its address in `sponsor` with `"microPool": true` and run the same commands.

### Same-block contention on a per-sender quota (QuotaSponsor)

QuotaSponsor has no shared pool by design, so its race is per sender: A, with exactly one call left, sends two valid sponsored requests back to back. Set `"quotaRace": true` in the proof config (it cannot be combined with `microPool`). The proof then runs only the two cases `race-a1` and `race-a2`.

- **Before sending,** it reads A's `callsLeft` through a `sponsorReads` getter whose first output is `callsLeft` (QuotaSponsor's `quotas(address)`), and refuses unless it is exactly 1. Grant that with `setQuota`, whose compare-and-set needs the current quota and version.
- **It passes only** when exactly one request is approved and the other is mined as a decline. The report names the sponsor's reason (`NoCallsLeft` here), but the rule does not depend on it. When both land in one block, they are judged together: A's balance must drop by exactly the declined request's fee, and `callsLeft` must drop by exactly one.
- **It never sends half a race.** A's second request is not broadcast unless the node took the first. If one member of the pair is already recorded, the other is never sent later: start a new state.
- **Tests:** an anvil test sends both `willPay` calls in one block (anvil cannot execute `0x53` itself). Unit tests cover the joint judging, the refusals and resume.

This exercises the per-sender rule under contention. It is not the challenge's micro-pool race, which needs a shared pool.

### RPC rate limits

A full proof run makes a few hundred RPC requests. `lk`, `deploy` and `prove` therefore throttle themselves to `LK_RPC_LIMIT`, which defaults to 450 requests per 300 seconds. Set it to `off` or another value, for example `LK_RPC_LIMIT=1000/60` for a dedicated endpoint.

Rate-limit replies are retried, whether they arrive as HTTP 429 or as a JSON-RPC rate-limit error, and the server's `Retry-After` is honoured. Re-sending a signed transaction is safe because it is the same bytes. If the throttle has to pause between the two transactions of a race, they may land in different blocks. The "at most one approved" rule still holds, but use a dedicated `LK_RPC` for the race.

## Layout

```
src/        tx.ts (0x53 codec)  preflight.ts  decision.ts (sponsor decline reasons)  flow.ts  attribute.ts  why.ts  monitor.ts  report.ts
            verify-code.ts  voucher.ts  prove.ts  deploy.ts  quota-deploy.ts  deploy-record.ts  rpc.ts  abi.ts  guard-abi.ts  cli.ts  ui-server.ts
            mcp.ts (agent tools)  index.ts (library entry)
src/pq/     wots.ts (WOTS+ signer and Merkle tree)  keystore.ts (one-time key state)
examples/   send-sponsored.ts  watch-sponsor.ts  mcp.config.example.json
contracts/  src/QuotaSponsor.sol (Atlantic sponsor)  src/GuardedSponsor.sol  src/interfaces/ISponsor.sol  src/pq/WotsVerifier.sol  src/examples/StoreApp.sol  test/
scripts/    prove.ts  deploy-quota.ts  deploy-guard.ts  ui.ts  gen-fixtures.ts (TS→Solidity parity fixtures)
web/        index.html (the console: one self-contained page)
docs/       console.png  proof.png (README screenshots)
test/       unit and property tests; *.anvil / e2e.*.local: full flows on a local anvil chain
```

## License

MIT
