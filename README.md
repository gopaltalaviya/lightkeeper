# Lightkeeper

Guardrails for gasless transactions on Pharos. Lightkeeper checks a sponsored (type `0x53`) transaction before it is sent, explains why a sponsor rejected it, and shows afterwards who paid for it. It also ships a sponsor contract with tight spending limits and an optional quantum-safe signing mode.

It has three parts:

| Part | What it does |
|---|---|
| **SDK** (`src/`) | Encodes and signs `0x53` transactions. Runs preflight checks, including the gas that `willPay` takes out of the transaction's gasLimit. Attributes fees by settlement. Monitors a sponsor's pool. Builds vouchers. Keeps the state of one-time keys. |
| **GuardedSponsor** (`contracts/`) | A `willPay` policy contract. It enforces a target and selector allowlist, per-call gas and value caps, fee caps, per-sender and pool budgets, a cooldown, a block list and a pause switch. It accepts vouchers signed with ECDSA or WOTS+, the quantum-safe option. |
| **`lk` CLI** | `doctor`, `preflight`, `send`, `attribute`, `monitor`, `voucher`, `keygen`, `explain`, plus `npm run prove` for boundary verification. |

## Quickstart

Requires Node 20 or newer. Foundry is needed only for the contracts.

```sh
npm install
npm test                 # unit tests (plus a local anvil integration test if anvil is installed)
npm run test:contracts   # forge tests

npm run lk -- doctor     # RPC, chain id, SponsorRegistry, key variables (values never printed)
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

### What preflight checks

| Check | Why it matters |
|---|---|
| Payer is a contract and implements `willPay` | Otherwise the protocol rejects the transaction. |
| `willPay` returns true, from the sender, at depth 1 | A rejection is decoded and explained (see `lk explain`). |
| The payer's vault is funded, with no withdrawal pending | An unfunded or withdrawing vault cannot pay. |
| The transaction body simulates without reverting | A reverted body is **still charged to the sponsor**. |
| gasLimit ≥ body + `willPay` gas + envelope overhead | `willPay` gas is deducted from the transaction's own gasLimit. A limit sized only for the body runs out of gas, and the sponsor pays for the failure. |

The water level `W = M·G·P` and the vault's `max_gasprice` are not exposed by the registry interface, so preflight reports them as unverified rather than assuming they are fine.

### Who paid?

`lk attribute <hash...>` reads every sponsored transaction in each block. It compares each payer's locked balance at blocks N-1 and N with the protocol settlement rule `charged = min(owed, L_prev, L_final)`. Other users of the same sponsor in that block are included, so a shared sponsor does not produce false mismatches. It also checks each sender's balance change, which shows whether the sender paid any gas.

The verdicts are `match`, `shortfall`, `vault-write-in-block` (a deposit or withdrawal happened in the same block) and `mismatch`. The vault balance is never used on its own.

### Pool monitor

`lk monitor <sponsor...>` reports the locked balance, any pending withdrawal, the burn rate (from `Sponsored` events) and the runway in transactions and hours. Exit codes are 0 (ok), 1 (warn) and 2 (critical); `--json` gives machine-readable output.

## GuardedSponsor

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

1. deploy;
2. `setRule`;
3. `setAllowlisted` for each sender;
4. `setRegistryMaxGasPrice`;
5. `fund`;
6. optionally, `setVoucherSigner`.

It records every hash in `deployment.json`.

- **To resume:** re-run with `--guard <address>`. Steps already on-chain are skipped.
- **Order matters:** a new vault's `max_gasprice` (P) is 0, and the node admits a sponsored transaction only when `max_fee_per_gas <= P`. So P is set before anything can be sponsored, and preflight checks it (`vault-gasprice`).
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
| An unsafe configuration | `setLimits` validation; `BadAdminRoot`; zero-address checks | forge config tests |
| A send that silently doubles after a timeout | The hash is printed before the broadcast; a failed send is checked by hash before it is reported | `flow.test.ts` |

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
- **Concurrency (bonus), with `"microPool": true`:** two racing requests, where at most one may be approved. The proof reconstructs their in-block execution order from the receipts.

Safety rules, because quotas are fixed:

- **Blocked before sending:** a case is not sent if its preflight already contradicts the expected outcome. For example:
  - a "rejected" case the sponsor would approve;
  - a "rejected" case that would fail for an unrelated reason, such as no balance.

  `--force` overrides this.
- **Saved before sending:** every transaction is signed and saved before it is broadcast. After a crash, a re-run settles it by its hash, re-sending the same bytes and never building a new transaction.
- **A stuck account is paused:** an account with an unmined transaction is skipped until that transaction settles.
- **Groups stay whole:** a race or an interleave is never split by `--only`.

Each case is sent **once**. Its result is recorded in `proof-state.json`, so a re-run never spends quota twice. The output is `SUBMISSION_PROOF.md`. It contains:

- the starting and final account snapshots;
- the transaction hashes and the node's response for each case;
- the per-block fee-attribution tables.

## Layout

```
src/        tx.ts (0x53 codec)  preflight.ts  attribute.ts  monitor.ts  voucher.ts  flow.ts  prove.ts  cli.ts
src/pq/     wots.ts (WOTS+ signer and Merkle tree)  keystore.ts (one-time key state)
contracts/  src/GuardedSponsor.sol  src/pq/WotsVerifier.sol  test/
scripts/    prove.ts  gen-fixtures.ts (TS→Solidity parity fixtures)
```

## License

MIT
