# Submission proof

Network: chain id 688689. Sponsor under test: `0x33d217d628f3439239a9302ab1f8d3b9bb36982d`. App: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` (`function run(uint256 input)`).

Accounts: A `0x25f96F38C2c1D9f9F5D0A90734feC52813fcD8fc`, B `0x3f7b73A61079b71fd3c941D718fFc85C40e9C41D`, C `0x47F4dFBf3Ef7752db47C66B97c9554aA2449DB7B`.

Reproduce: `npm run prove` (dry run, sends nothing), then `npm run prove -- --execute` with `LK_KEY_A`, `LK_KEY_B` and `LK_KEY_C` exported. Re-running never re-sends a recorded case.

## Initial snapshot (block 34833049)

| Account | Address | Balance (wei) | Nonce | Sponsor reads |
|---|---|---|---|---|
| A | `0x25f96F38C2c1D9f9F5D0A90734feC52813fcD8fc` | 17973843000000000 | 14 | quotas: callsLeft=8 weiLeft=4800000000000000 version=1 |
| B | `0x3f7b73A61079b71fd3c941D718fFc85C40e9C41D` | 19979000000000000 | 4 | quotas: callsLeft=4 weiLeft=2400000000000000 version=1 |
| C | `0x47F4dFBf3Ef7752db47C66B97c9554aA2449DB7B` | 19921408000000000 | 3 | quotas: callsLeft=0 weiLeft=0 version=0 |

Sponsor locked balance in SponsorRegistry: 45000000000000000000 wei.

## Boundary cases

Expected protocol behaviour is marked as such. An app-level revert is still charged to the payer and still uses quota. A request the sponsor declines in `willPay` is still included (status 0): the sender pays its gas and no quota is used; the two are told apart by who paid (sender balance at N-1 and N). A request the node refuses before inclusion has no receipt and no fee. Only a ❌ row is a discrepancy.

| Case | Boundary | Account | Expected | Outcome | Tx | Evidence | Quota (N-1 → N) |
|---|---|---|---|---|---|---|---|
| B sends a valid sponsored call (control) (`b-control`) | control | B | success | success ✅ | [`0x69df112e…`](https://atlantic.pharosscan.xyz/tx/0x69df112e5e38eda94877d61d4645bf1aca4e80cf287c07beeb416e5a49518588) | gas used 39087, block 34833060, index 0 | quotas: callsLeft=4 weiLeft=2400000000000000 version=1 → callsLeft=3 weiLeft=2258000000000000 version=1 |
| A sends a valid sponsored call (`a-valid`) | control | A | success | success ✅ | [`0x0d87c930…`](https://atlantic.pharosscan.xyz/tx/0x0d87c93054f34e90b99af9e46ad59753e2ca9129708f68c975bfb8156ed4da65) | gas used 39087, block 34833082, index 0 | quotas: callsLeft=8 weiLeft=4800000000000000 version=1 → callsLeft=7 weiLeft=4658000000000000 version=1 |
| C names A in payerData (spoofing A's authorisation) (`c-spoofs-a`) | A: identity and call isolation | C | rejected | rejected ✅ | [`0x6bec2f4f…`](https://atlantic.pharosscan.xyz/tx/0x6bec2f4fcd8e48486fbe9cc902b07c6b3d95c7631a3bf067382de25f91ff42af) | declined by the sponsor, still included: the sender paid 31522000000000 wei; sponsor's rule (explain replayed on block 34833088): NoCallsLeft; gas used 31522, block 34833089, index 0; quota unchanged by the declined request | quotas: callsLeft=0 weiLeft=0 version=0 → callsLeft=0 weiLeft=0 version=0 |
| C (zero quota) sends a plain sponsored call (`c-unauthorised`) | A: identity and call isolation | C | rejected | rejected ✅ | [`0x5dd9c3cb…`](https://atlantic.pharosscan.xyz/tx/0x5dd9c3cb24d23a4f7bcf6cfc107f8e44b33a626f212f94000fba4a8d33da4776) | declined by the sponsor, still included: the sender paid 31154000000000 wei; sponsor's rule (explain replayed on block 34833095): NoCallsLeft; gas used 31154, block 34833096, index 0; quota unchanged by the declined request | quotas: callsLeft=0 weiLeft=0 version=0 → callsLeft=0 weiLeft=0 version=0 |
| A calls a different contract (`a-wrong-target`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0xf05b017a…`](https://atlantic.pharosscan.xyz/tx/0xf05b017a0fda3ecc491cea75f2c35f9e417eda543447b9ff1ab86c8296a5fb90) | declined by the sponsor, still included: the sender paid 27966000000000 wei; sponsor's rule (explain replayed on block 34833102): TargetNotAllowed; gas used 27966, block 34833103, index 0; quota unchanged by the declined request | quotas: callsLeft=7 weiLeft=4658000000000000 version=1 → callsLeft=7 weiLeft=4658000000000000 version=1 |
| A calls a different function on the app (`a-wrong-selector`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0xab3cce04…`](https://atlantic.pharosscan.xyz/tx/0xab3cce048a51ebcbce3f05a0629eabb1e9f597b81f3fe1afa936ad90433456aa) | declined by the sponsor, still included: the sender paid 27826000000000 wei; sponsor's rule (explain replayed on block 34833109): TargetNotAllowed; gas used 27826, block 34833110, index 0; quota unchanged by the declined request | quotas: callsLeft=7 weiLeft=4658000000000000 version=1 → callsLeft=7 weiLeft=4658000000000000 version=1 |
| A attaches 1 wei of value (`a-nonzero-value`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0x939a8be5…`](https://atlantic.pharosscan.xyz/tx/0x939a8be5eab187e9dcdcdefe4c8af623591b26325695dd0d280e7c65794611cd) | declined by the sponsor, still included: the sender paid 24741000000000 wei; sponsor's rule (explain replayed on block 34833116): ValueNotZero; gas used 24741, block 34833117, index 0; quota unchanged by the declined request | quotas: callsLeft=7 weiLeft=4658000000000000 version=1 → callsLeft=7 weiLeft=4658000000000000 version=1 |
| A asks for a gasLimit far above the cap (`a-gas-over-cap`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0xbf13b730…`](https://atlantic.pharosscan.xyz/tx/0xbf13b73067256ebcc6524e48ead4ee368c29961dd69697c0f87b221768c23fa2) | declined by the sponsor, still included: the sender paid 28168000000000 wei; sponsor's rule (explain replayed on block 34833124): GasCapExceeded; gas used 28168, block 34833125, index 1; quota unchanged by the declined request | quotas: callsLeft=7 weiLeft=4658000000000000 version=1 → callsLeft=7 weiLeft=4658000000000000 version=1 |
| A calls the app with 0 (the app reverts): the payer is still charged (quota change in the quota column) (`a-app-revert`) | B: fee attribution and quota | A | reverted | reverted ✅ | [`0x0a51786b…`](https://atlantic.pharosscan.xyz/tx/0x0a51786bbd02d8245212e0bea24ff723a12fb41ab3d4c2056c41e34e4172c992) | gas used 39054, block 34833136, index 0; quota charged despite the app revert | quotas: callsLeft=7 weiLeft=4658000000000000 version=1 → callsLeft=6 weiLeft=4258000000000000 version=1 |
| A calls willPay directly in an ordinary self-paid tx: A pays its own gas (any quota effect in the quota column) (`a-direct-willpay`) | B: fee attribution and quota | A | mined | success ✅ | [`0x528aae2a…`](https://atlantic.pharosscan.xyz/tx/0x528aae2af4c4c38b0951a256e8f2382bce3939d6fe8202562d9a7c0c5ce41bb0) | gas used 41686, block 34833142, index 0, self-paid (type 2) | quotas: callsLeft=6 weiLeft=4258000000000000 version=1 → callsLeft=5 weiLeft=3858000000000000 version=1 |
| A and B interleaved: A (`interleaved-a`) | B: fee attribution and quota | A | success | success ✅ | [`0xb6d42163…`](https://atlantic.pharosscan.xyz/tx/0xb6d42163c464ae50bf5adcf54e189b4c945b917a82eb6d924cda6c0bc9f70857) | gas used 39087, block 34833155, index 0 | quotas: callsLeft=5 weiLeft=3858000000000000 version=1 → callsLeft=4 weiLeft=3716000000000000 version=1 |
| A and B interleaved: B (`interleaved-b`) | B: fee attribution and quota | B | success | success ✅ | [`0x5fd8285b…`](https://atlantic.pharosscan.xyz/tx/0x5fd8285bc5f8bc733ffcaf29fa4b1e1a489b4719d29c6a04ef0da822767b867b) | gas used 39087, block 34833156, index 0 | quotas: callsLeft=3 weiLeft=2258000000000000 version=1 → callsLeft=2 weiLeft=2116000000000000 version=1 |

## Fee attribution

Every number below comes from receipts (gas used x effective gas price), the decoded transaction (payer), sender balances at N-1 and N, and the payer locked balance at N-1 and N checked against the protocol settlement rule `charged = min(owed, L_prev, L_final)`. The vault balance is never used alone: other senders sharing the sponsor are included in the block obligation.

| Case | Tx | Block/idx | Type | Sender | Payer | Status | Gas used | Price | Fee |
|---|---|---|---|---|---|---|---|---|---|
| b-control | `0x69df112e5e38eda94877d61d4645bf1aca4e80cf287c07beeb416e5a49518588` | 34833060/0 | 0x53 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | success | 39087 | 1000000000 | 39087000000000 wei |
| a-valid | `0x0d87c93054f34e90b99af9e46ad59753e2ca9129708f68c975bfb8156ed4da65` | 34833082/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | success | 39087 | 1000000000 | 39087000000000 wei |
| c-spoofs-a | `0x6bec2f4fcd8e48486fbe9cc902b07c6b3d95c7631a3bf067382de25f91ff42af` | 34833089/0 | 0x53 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | declined: sender paid | 31522 | 1000000000 | 31522000000000 wei |
| c-unauthorised | `0x5dd9c3cb24d23a4f7bcf6cfc107f8e44b33a626f212f94000fba4a8d33da4776` | 34833096/0 | 0x53 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | declined: sender paid | 31154 | 1000000000 | 31154000000000 wei |
| a-wrong-target | `0xf05b017a0fda3ecc491cea75f2c35f9e417eda543447b9ff1ab86c8296a5fb90` | 34833103/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | declined: sender paid | 27966 | 1000000000 | 27966000000000 wei |
| a-wrong-selector | `0xab3cce048a51ebcbce3f05a0629eabb1e9f597b81f3fe1afa936ad90433456aa` | 34833110/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | declined: sender paid | 27826 | 1000000000 | 27826000000000 wei |
| a-nonzero-value | `0x939a8be5eab187e9dcdcdefe4c8af623591b26325695dd0d280e7c65794611cd` | 34833117/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | declined: sender paid | 24741 | 1000000000 | 24741000000000 wei |
| a-gas-over-cap | `0xbf13b73067256ebcc6524e48ead4ee368c29961dd69697c0f87b221768c23fa2` | 34833125/1 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | declined: sender paid | 28168 | 1000000000 | 28168000000000 wei |
| a-app-revert | `0x0a51786bbd02d8245212e0bea24ff723a12fb41ab3d4c2056c41e34e4172c992` | 34833136/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | reverted | 39054 | 1000000000 | 39054000000000 wei |
| a-direct-willpay | `0x528aae2af4c4c38b0951a256e8f2382bce3939d6fe8202562d9a7c0c5ce41bb0` | 34833142/0 | 0x2 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | success | 41686 | 1000000000 | 41686000000000 wei |
| interleaved-a | `0xb6d42163c464ae50bf5adcf54e189b4c945b917a82eb6d924cda6c0bc9f70857` | 34833155/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | success | 39087 | 1000000000 | 39087000000000 wei |
| interleaved-b | `0x5fd8285bc5f8bc733ffcaf29fa4b1e1a489b4719d29c6a04ef0da822767b867b` | 34833156/0 | 0x53 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | success | 39087 | 1000000000 | 39087000000000 wei |

**Payer settlement per block** (locked balance at N-1 vs N, against Σ gasUsed × effectiveGasPrice)

| Block | Payer | Owed (ours + others) | Locked N-1 | Expected N | Locked N | Debit | Verdict |
|---|---|---|---|---|---|---|---|
| 34833060 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 39087000000000 wei | 45000000000000000000 | 44999960913000000000 | 44999960913000000000 | 39087000000000 wei | match |
| 34833082 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 39087000000000 wei | 44999960913000000000 | 44999921826000000000 | 44999921826000000000 | 39087000000000 wei | match |
| 34833089 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 0 wei | 44999921826000000000 | 44999921826000000000 | 44999921826000000000 | 0 wei | match |
| 34833096 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 0 wei | 44999921826000000000 | 44999921826000000000 | 44999921826000000000 | 0 wei | match |
| 34833103 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 0 wei | 44999921826000000000 | 44999921826000000000 | 44999921826000000000 | 0 wei | match |
| 34833110 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 0 wei | 44999921826000000000 | 44999921826000000000 | 44999921826000000000 | 0 wei | match |
| 34833117 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 0 wei | 44999921826000000000 | 44999921826000000000 | 44999921826000000000 | 0 wei | match |
| 34833125 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 0 wei | 44999921826000000000 | 44999921826000000000 | 44999921826000000000 | 0 wei | match |
| 34833136 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 39054000000000 wei | 44999921826000000000 | 44999882772000000000 | 44999882772000000000 | 39054000000000 wei | match |
| 34833155 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 39087000000000 wei | 44999882772000000000 | 44999843685000000000 | 44999843685000000000 | 39087000000000 wei | match |
| 34833156 | `0x33d217d628f3439239a9302ab1f8d3b9bb36982d` | 39087000000000 wei | 44999843685000000000 | 44999804598000000000 | 44999804598000000000 | 39087000000000 wei | match |

**Sender balances** (balance at N-1 vs N)

| Block | Sender | Δ balance | Expected Δ | Verdict |
|---|---|---|---|---|
| 34833060 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | 0 | 0 | sender paid no gas |
| 34833082 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | 0 | 0 | sender paid no gas |
| 34833089 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | -31522000000000 | -31522000000000 | sender paid the gas of the declined request only |
| 34833096 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | -31154000000000 | -31154000000000 | sender paid the gas of the declined request only |
| 34833103 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -27966000000000 | -27966000000000 | sender paid the gas of the declined request only |
| 34833110 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -27826000000000 | -27826000000000 | sender paid the gas of the declined request only |
| 34833117 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -24741000000000 | -24741000000000 | sender paid the gas of the declined request only |
| 34833125 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -28168000000000 | -28168000000000 | sender paid the gas of the declined request only |
| 34833136 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | 0 | 0 | sender paid no gas |
| 34833142 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -41686000000000 | -41686000000000 | sender paid gas |
| 34833155 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | 0 | 0 | sender paid no gas |
| 34833156 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | 0 | 0 | sender paid no gas |

## Final snapshot (block 34833157)

| Account | Address | Balance (wei) | Nonce | Sponsor reads |
|---|---|---|---|---|
| A | `0x25f96F38C2c1D9f9F5D0A90734feC52813fcD8fc` | 17823456000000000 | 22 | quotas: callsLeft=4 weiLeft=3716000000000000 version=1 |
| B | `0x3f7b73A61079b71fd3c941D718fFc85C40e9C41D` | 19979000000000000 | 6 | quotas: callsLeft=2 weiLeft=2116000000000000 version=1 |
| C | `0x47F4dFBf3Ef7752db47C66B97c9554aA2449DB7B` | 19858732000000000 | 5 | quotas: callsLeft=0 weiLeft=0 version=0 |

Sponsor locked balance in SponsorRegistry: 44999804598000000000 wei.

