# Submission proof

Network: chain id 688689. Sponsor under test: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`. App: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` (`function run(uint256 input)`).

Accounts: A `0x25f96F38C2c1D9f9F5D0A90734feC52813fcD8fc`, B `0x3f7b73A61079b71fd3c941D718fFc85C40e9C41D`, C `0x47F4dFBf3Ef7752db47C66B97c9554aA2449DB7B`.

Reproduce: `npm run prove` (dry run, sends nothing), then `npm run prove -- --execute` with `LK_KEY_A`, `LK_KEY_B` and `LK_KEY_C` exported. Re-running never re-sends a recorded case.

## Initial snapshot (block 34297938)

| Account | Address | Balance (wei) | Nonce | Sponsor reads |
|---|---|---|---|---|
| A | `0x25f96F38C2c1D9f9F5D0A90734feC52813fcD8fc` | 19979000000000000 | 1 | remainingBudgetWei: 20000000000000000 |
| B | `0x3f7b73A61079b71fd3c941D718fFc85C40e9C41D` | 19979000000000000 | 1 | remainingBudgetWei: 10000000000000000 |
| C | `0x47F4dFBf3Ef7752db47C66B97c9554aA2449DB7B` | 19979000000000000 | 1 | remainingBudgetWei: 0 |

Sponsor locked balance in SponsorRegistry: 409998561455000000000 wei.

## Boundary cases

Expected protocol behaviour is marked as such. An app-level revert is still charged to the payer and still uses quota. A request the sponsor declines in `willPay` is still included (status 0): the sender pays its gas and no quota is used; the two are told apart by who paid (sender balance at N-1 and N). A request the node refuses before inclusion has no receipt and no fee. Only a ❌ row is a discrepancy.

| Case | Boundary | Account | Expected | Outcome | Tx | Evidence | Quota (N-1 → N) |
|---|---|---|---|---|---|---|---|
| B sends a valid sponsored call (control) (`b-control`) | control | B | success | success ✅ | [`0xe00fa990…`](https://atlantic.pharosscan.xyz/tx/0xe00fa990c58a59553c934c0b7fc86cb19709edfc8e4039d4e29d45c07c3bf1b1) | gas used 34266, block 34297941, index 0 | remainingBudgetWei: 10000000000000000 → 9872000000000000 |
| A sends a valid sponsored call (`a-valid`) | control | A | success | success ✅ | [`0x9f3c3b00…`](https://atlantic.pharosscan.xyz/tx/0x9f3c3b00808e9a7b0dd249fac0cba99bb77ebf1d2e7eaf1f12eb8c6c4f80cbc7) | gas used 34266, block 34297966, index 0 | remainingBudgetWei: 20000000000000000 → 19872000000000000 |
| C names A in payerData (spoofing A's authorisation) (`c-spoofs-a`) | A: identity and call isolation | C | rejected | rejected ✅ | [`0xbad5a0fe…`](https://atlantic.pharosscan.xyz/tx/0xbad5a0fec7ac5ca7f49f5281cbf7f019616d062f2efe14ce80a1e4a6ba68cc6d) | declined by the sponsor, still included: the sender paid 28980000000000 wei; sponsor's rule (checkPayment replayed on block 34297973): InsufficientBudget; gas used 28980, block 34297974, index 0; quota unchanged by the declined request | remainingBudgetWei: 0 → 0 |
| C (zero quota) sends a plain sponsored call (`c-unauthorised`) | A: identity and call isolation | C | rejected | rejected ✅ | [`0xdc667428…`](https://atlantic.pharosscan.xyz/tx/0xdc667428bf41b12249ffd1b45f43b7b4521e6a8aea0b22c1167ca389723c4b77) | declined by the sponsor, still included: the sender paid 28612000000000 wei; sponsor's rule (checkPayment replayed on block 34297980): InsufficientBudget; gas used 28612, block 34297981, index 0; quota unchanged by the declined request | remainingBudgetWei: 0 → 0 |
| A calls a different contract (`a-wrong-target`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0xb2c88272…`](https://atlantic.pharosscan.xyz/tx/0xb2c88272d99121747ff02dec70063d65daded0cc9aa6ec4af3d7737d3d590719) | declined by the sponsor, still included: the sender paid 27370000000000 wei; sponsor's rule (checkPayment replayed on block 34297987): WrongTarget; gas used 27370, block 34297988, index 0; quota unchanged by the declined request | remainingBudgetWei: 19872000000000000 → 19872000000000000 |
| A calls a different function on the app (`a-wrong-selector`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0x086f4a63…`](https://atlantic.pharosscan.xyz/tx/0x086f4a6375c114047d1c0495443ebb8169a7cd97baf7d52409ef162f520abce7) | declined by the sponsor, still included: the sender paid 27983000000000 wei; sponsor's rule (checkPayment replayed on block 34297993): WrongSelector; gas used 27983, block 34297994, index 0; quota unchanged by the declined request | remainingBudgetWei: 19872000000000000 → 19872000000000000 |
| A attaches 1 wei of value (`a-nonzero-value`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0xf3aa0484…`](https://atlantic.pharosscan.xyz/tx/0xf3aa0484bbbc31cbd7cb785f76df57d3791ec3346d77f28742779e836a31ada4) | declined by the sponsor, still included: the sender paid 27399000000000 wei; sponsor's rule (checkPayment replayed on block 34297999): NonZeroValue; gas used 27399, block 34298000, index 0; quota unchanged by the declined request | remainingBudgetWei: 19872000000000000 → 19872000000000000 |
| A asks for a gasLimit far above the cap (`a-gas-over-cap`) | A: identity and call isolation | A | rejected | rejected ✅ | [`0x62bf5c9e…`](https://atlantic.pharosscan.xyz/tx/0x62bf5c9e3e8a2b03b1e20cef6a839dc79c9eed4383570cf470fff660d8c4954d) | declined by the sponsor, still included: the sender paid 28318000000000 wei; sponsor's rule (checkPayment replayed on block 34298006): GasLimitTooHigh; gas used 28318, block 34298007, index 0; quota unchanged by the declined request | remainingBudgetWei: 19872000000000000 → 19872000000000000 |
| A calls the app with 0 (the app reverts): the payer is still charged (quota change in the quota column) (`a-app-revert`) | B: fee attribution and quota | A | reverted | reverted ✅ | [`0x542914f8…`](https://atlantic.pharosscan.xyz/tx/0x542914f84c4bec04a6bc4675c09249d2601e569a2d6ab8139eb1906e63c34acb) | gas used 34233, block 34298014, index 0; quota charged despite the app revert | remainingBudgetWei: 19872000000000000 → 19472000000000000 |
| A calls willPay directly in an ordinary self-paid tx: A pays its own gas (any quota effect in the quota column) (`a-direct-willpay`) | B: fee attribution and quota | A | mined | success ✅ | [`0x5d587e83…`](https://atlantic.pharosscan.xyz/tx/0x5d587e8358f6f555718d1d67d776080677e76c01580d38c34eb57592291699c3) | gas used 36865, block 34298018, index 0, self-paid (type 2) | remainingBudgetWei: 19472000000000000 → 19072000000000000 |
| A and B interleaved: A (`interleaved-a`) | B: fee attribution and quota | A | success | success ✅ | [`0xf5ab3727…`](https://atlantic.pharosscan.xyz/tx/0xf5ab3727291727a1e13e7eb32524874e6ad11144797c28acbbe0dcd5d0509660) | gas used 34266, block 34298032, index 0 | remainingBudgetWei: 19072000000000000 → 18944000000000000 |
| A and B interleaved: B (`interleaved-b`) | B: fee attribution and quota | B | success | success ✅ | [`0xfda4b6d7…`](https://atlantic.pharosscan.xyz/tx/0xfda4b6d7ea49b5a6c67f5427ab71065c71f1bd13bac880db6fe11a190dbf0fbc) | gas used 34266, block 34298032, index 1 | remainingBudgetWei: 9872000000000000 → 9744000000000000 |

## Fee attribution

Every number below comes from receipts (gas used x effective gas price), the decoded transaction (payer), sender balances at N-1 and N, and the payer locked balance at N-1 and N checked against the protocol settlement rule `charged = min(owed, L_prev, L_final)`. The vault balance is never used alone: other senders sharing the sponsor are included in the block obligation.

| Case | Tx | Block/idx | Type | Sender | Payer | Status | Gas used | Price | Fee |
|---|---|---|---|---|---|---|---|---|---|
| b-control | `0xe00fa990c58a59553c934c0b7fc86cb19709edfc8e4039d4e29d45c07c3bf1b1` | 34297941/0 | 0x53 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | success | 34266 | 1000000000 | 34266000000000 wei |
| a-valid | `0x9f3c3b00808e9a7b0dd249fac0cba99bb77ebf1d2e7eaf1f12eb8c6c4f80cbc7` | 34297966/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | success | 34266 | 1000000000 | 34266000000000 wei |
| c-spoofs-a | `0xbad5a0fec7ac5ca7f49f5281cbf7f019616d062f2efe14ce80a1e4a6ba68cc6d` | 34297974/0 | 0x53 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | declined: sender paid | 28980 | 1000000000 | 28980000000000 wei |
| c-unauthorised | `0xdc667428bf41b12249ffd1b45f43b7b4521e6a8aea0b22c1167ca389723c4b77` | 34297981/0 | 0x53 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | declined: sender paid | 28612 | 1000000000 | 28612000000000 wei |
| a-wrong-target | `0xb2c88272d99121747ff02dec70063d65daded0cc9aa6ec4af3d7737d3d590719` | 34297988/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | declined: sender paid | 27370 | 1000000000 | 27370000000000 wei |
| a-wrong-selector | `0x086f4a6375c114047d1c0495443ebb8169a7cd97baf7d52409ef162f520abce7` | 34297994/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | declined: sender paid | 27983 | 1000000000 | 27983000000000 wei |
| a-nonzero-value | `0xf3aa0484bbbc31cbd7cb785f76df57d3791ec3346d77f28742779e836a31ada4` | 34298000/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | declined: sender paid | 27399 | 1000000000 | 27399000000000 wei |
| a-gas-over-cap | `0x62bf5c9e3e8a2b03b1e20cef6a839dc79c9eed4383570cf470fff660d8c4954d` | 34298007/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | declined: sender paid | 28318 | 1000000000 | 28318000000000 wei |
| a-app-revert | `0x542914f84c4bec04a6bc4675c09249d2601e569a2d6ab8139eb1906e63c34acb` | 34298014/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | reverted | 34233 | 1000000000 | 34233000000000 wei |
| a-direct-willpay | `0x5d587e8358f6f555718d1d67d776080677e76c01580d38c34eb57592291699c3` | 34298018/0 | 0x2 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | success | 36865 | 1000000000 | 36865000000000 wei |
| interleaved-a | `0xf5ab3727291727a1e13e7eb32524874e6ad11144797c28acbbe0dcd5d0509660` | 34298032/0 | 0x53 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | success | 34266 | 1000000000 | 34266000000000 wei |
| interleaved-b | `0xfda4b6d7ea49b5a6c67f5427ab71065c71f1bd13bac880db6fe11a190dbf0fbc` | 34298032/1 | 0x53 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | success | 34266 | 1000000000 | 34266000000000 wei |

**Payer settlement per block** (locked balance at N-1 vs N, against Σ gasUsed × effectiveGasPrice)

| Block | Payer | Owed (ours + others) | Locked N-1 | Expected N | Locked N | Debit | Verdict |
|---|---|---|---|---|---|---|---|
| 34297941 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 34266000000000 wei | 409998561455000000000 | 409998527189000000000 | 409998527189000000000 | 34266000000000 wei | match |
| 34297966 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 34266000000000 wei | 409998527189000000000 | 409998492923000000000 | 409998492923000000000 | 34266000000000 wei | match |
| 34297974 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 0 wei | 409998492923000000000 | 409998492923000000000 | 409998492923000000000 | 0 wei | match |
| 34297981 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 0 wei | 409998492923000000000 | 409998492923000000000 | 409998492923000000000 | 0 wei | match |
| 34297988 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 0 wei | 409998492923000000000 | 409998492923000000000 | 409998492923000000000 | 0 wei | match |
| 34297994 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 0 wei | 409998492923000000000 | 409998492923000000000 | 409998492923000000000 | 0 wei | match |
| 34298000 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 0 wei | 409998492923000000000 | 409998492923000000000 | 409998492923000000000 | 0 wei | match |
| 34298007 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 0 wei | 409998492923000000000 | 409998492923000000000 | 409998492923000000000 | 0 wei | match |
| 34298014 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 34233000000000 wei | 409998492923000000000 | 409998458690000000000 | 409998458690000000000 | 34233000000000 wei | match |
| 34298032 | `0xfa219f1493d5ee63cebc266327e40f0a299d431b` | 68532000000000 wei | 409998458690000000000 | 409998390158000000000 | 409998390158000000000 | 68532000000000 wei | match |

**Sender balances** (balance at N-1 vs N)

| Block | Sender | Δ balance | Expected Δ | Verdict |
|---|---|---|---|---|
| 34297941 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | 0 | 0 | sender paid no gas |
| 34297966 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | 0 | 0 | sender paid no gas |
| 34297974 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | -28980000000000 | -28980000000000 | sender paid the gas of the declined request only |
| 34297981 | `0x47f4dfbf3ef7752db47c66b97c9554aa2449db7b` | -28612000000000 | -28612000000000 | sender paid the gas of the declined request only |
| 34297988 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -27370000000000 | -27370000000000 | sender paid the gas of the declined request only |
| 34297994 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -27983000000000 | -27983000000000 | sender paid the gas of the declined request only |
| 34298000 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -27399000000000 | -27399000000000 | sender paid the gas of the declined request only |
| 34298007 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -28318000000000 | -28318000000000 | sender paid the gas of the declined request only |
| 34298014 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | 0 | 0 | sender paid no gas |
| 34298018 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | -36865000000000 | -36865000000000 | sender paid gas |
| 34298032 | `0x25f96f38c2c1d9f9f5d0a90734fec52813fcd8fc` | 0 | 0 | sender paid no gas |
| 34298032 | `0x3f7b73a61079b71fd3c941d718ffc85c40e9c41d` | 0 | 0 | sender paid no gas |

## Final snapshot (block 34298035)

| Account | Address | Balance (wei) | Nonce | Sponsor reads |
|---|---|---|---|---|
| A | `0x25f96F38C2c1D9f9F5D0A90734feC52813fcD8fc` | 19831065000000000 | 9 | remainingBudgetWei: 18944000000000000 |
| B | `0x3f7b73A61079b71fd3c941D718fFc85C40e9C41D` | 19979000000000000 | 3 | remainingBudgetWei: 9744000000000000 |
| C | `0x47F4dFBf3Ef7752db47C66B97c9554aA2449DB7B` | 19921408000000000 | 3 | remainingBudgetWei: 0 |

Sponsor locked balance in SponsorRegistry: 409998390158000000000 wei.

