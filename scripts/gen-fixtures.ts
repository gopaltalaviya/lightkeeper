// Writes the cross-implementation fixtures under contracts/test/fixtures/:
//   wots.json    : a WOTS+ signature made by the TypeScript signer
//   voucher.json : ECDSA and WOTS+ voucher payerData built by src/voucher.ts for a fixed context
// The Solidity tests check that the contract accepts exactly what the TypeScript SDK produces.
// Every key here is a public test fixture derived from a fixed label; none controls real funds.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, keccak256, parseAbi, toHex, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { WotsTree } from '../src/pq/wots.ts';
import { buildEcdsaPayerData, buildWotsPayerData, voucherDigest, type GuardDomain, type Voucher } from '../src/voucher.ts';
import type { SponsoredTxFields } from '../src/tx.ts';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'contracts', 'test', 'fixtures');
mkdirSync(dir, { recursive: true });
const write = (name: string, obj: unknown) => {
  const json = JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n';
  writeFileSync(join(dir, name), json);
  console.log('wrote', join('contracts', 'test', 'fixtures', name));
};

// ---- wots.json
const secret = keccak256(toHex('fixture seed'));
{
  const tree = new WotsTree(secret, 3);
  const message = keccak256(toHex('cross-implementation message'));
  const leaf = 5;
  const sig = tree.sign(leaf, message);
  write('wots.json', { secret, root: tree.root, pubSeed: tree.pubSeed, leaf, message, chains: sig.chains, authPath: sig.authPath });
}

// ---- voucher.json
{
  const domain: GuardDomain = { chainId: 688689n, verifyingContract: '0x000000000000000000000000000000000000beef' };
  const signerKey = keccak256(toHex('voucher fixture key'));
  const signer = privateKeyToAccount(signerKey);
  const sender: Address = '0x00000000000000000000000000000000000a11ce';
  const to: Address = '0x0000000000000000000000000000000000000a99';
  const data = encodeFunctionData({ abi: parseAbi(['function bump(uint256)']), functionName: 'bump', args: [1n] });
  const tx: SponsoredTxFields = {
    chainId: domain.chainId, nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 2_000_000_000n, gasLimit: 400_000n,
    to, value: 0n, data, accessList: [], payer: domain.verifyingContract, payerData: '0x',
  };
  const base: Voucher = { kind: 0, expiry: 2_000_000_000n, nonce: 42n, sessionUntil: 0n, sessionCalls: 0, sessionWei: 0n };
  const tree = new WotsTree(secret, 3);
  const wotsLeaf = 6;
  const wotsVoucher = { ...base, nonce: BigInt(wotsLeaf) };
  write('voucher.json', {
    chainId: domain.chainId,
    verifyingContract: domain.verifyingContract,
    signer: signer.address,
    sender,
    to,
    data,
    gasLimit: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas,
    pqRoot: tree.root,
    pqPubSeed: tree.pubSeed,
    pqHeight: 3,
    ecdsaDigest: voucherDigest(domain, tx, sender, base),
    ecdsaPayerData: await buildEcdsaPayerData(domain, tx, sender, base, signer),
    wotsDigest: voucherDigest(domain, tx, sender, wotsVoucher),
    wotsPayerData: buildWotsPayerData(domain, tx, sender, base, tree, wotsLeaf),
  });
}
