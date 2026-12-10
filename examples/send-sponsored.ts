/**
 * Check, sign and send one sponsored (type 0x53) call with the SDK, then show who paid.
 *
 *   export LK_SENDER_KEY=0x...            # an activated account
 *   npx tsx examples/send-sponsored.ts <app> <sponsor> [number]
 *
 * In your own project, import from 'lightkeeper' instead of '../src/index.ts'.
 */
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ATLANTIC, broadcast, buildTx, httpRequest, reconcile, renderMarkdown, rpcClient, signSponsoredTx, sizedPreflight, sponsoredTxHash, waitReceipt } from '../src/index.ts';

const [app, sponsor, n = '1'] = process.argv.slice(2);
const key = process.env.LK_SENDER_KEY;
if (!app || !sponsor || !key) {
  console.error('usage: LK_SENDER_KEY=0x... npx tsx examples/send-sponsored.ts <app> <sponsor> [number]');
  process.exit(1);
}

const req = httpRequest(process.env.LK_RPC ?? ATLANTIC.rpc);
const account = privateKeyToAccount(key as Hex);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 1. Build the transaction and size its gasLimit from a simulation (call + willPay + overhead).
const data = encodeFunctionData({ abi: parseAbi(['function store(uint256 x)']), args: [BigInt(n)] });
const draft = await buildTx(req, account.address, { to: app as Address, data, payer: sponsor as Address });
if (draft.chainId !== ATLANTIC.chainId) throw new Error(`unexpected chain id ${draft.chainId}`);
const { tx, r } = await sizedPreflight(req, ATLANTIC.registry, draft, account.address, false);

// 2. Never sign a transaction that preflight says will fail: a reverted call is still charged.
for (const c of r.checks) console.log(c.status.toUpperCase().padEnd(5), c.id.padEnd(15), c.detail);
if (!r.ok) process.exit(1);

// 3. Sign and send once. The hash is known before the broadcast, so it can never be lost.
const raw = await signSponsoredTx(tx, account);
console.log('sending', sponsoredTxHash(raw));
const sent = await broadcast(req, raw);
if (sent.accepted === false) throw new Error(`rejected by the node: ${sent.error}`);
const receipt = await waitReceipt(req, sent.hash, sleep);
if (!receipt) throw new Error(`not mined yet; check later: ${sent.hash}`);
console.log(receipt.status === '0x1' ? 'success' : 'reverted (the sponsor was still charged)', 'in block', BigInt(receipt.blockNumber));

// 4. Who paid: receipts and the sponsor vault settlement, block by block.
console.log(renderMarkdown(await reconcile(rpcClient(req), ATLANTIC.registry, [sent.hash])));
