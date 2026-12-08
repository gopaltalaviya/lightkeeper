/**
 * npm run deploy -- --app <addr> --call "function store(uint256 x)" [--allow a,b] [--max-gas 200000]
 *                   [--max-fee 1000000000] [--vault-max-gas-price <wei>] [--fund <wei>] [--guard <addr>]
 *                   [--voucher-signer <addr>] [--out deployment.json]
 *
 * Deploys and configures a GuardedSponsor with LK_DEPLOYER_KEY (environment only). Re-run with
 * --guard <addr> to resume: steps already on-chain are skipped. Writes the addresses and tx hashes to --out.
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isAddress, type Address, type Hex } from 'viem';
import { defaultLimits, deployGuard } from '../src/deploy.ts';
import { httpRequest } from '../src/rpc.ts';

const { values: o } = parseArgs({
  options: {
    app: { type: 'string' },
    call: { type: 'string' },
    allow: { type: 'string', default: '' },
    'max-gas': { type: 'string', default: '200000' },
    'max-fee': { type: 'string', default: '1000000000' },
    'vault-max-gas-price': { type: 'string' },
    fund: { type: 'string', default: '0' },
    guard: { type: 'string' },
    'voucher-signer': { type: 'string' },
    out: { type: 'string', default: 'deployment.json' },
  },
  strict: true,
});

const fail = (m: string): never => {
  console.error(m);
  process.exit(1);
};
const whole = (s: string, what: string) => (/^\d+$/.test(s) ? BigInt(s) : fail(`${what} must be a whole number of wei/gas`));
const addr = (s: string | undefined, what: string) => (s && isAddress(s) ? (s as Address) : fail(`${what} must be an address`));

const key = process.env.LK_DEPLOYER_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) fail('LK_DEPLOYER_KEY is not set (or malformed); export it in your shell');
if (!o.call) fail('--call is required, e.g. --call "function store(uint256 x)"');

const maxGas = whole(o['max-gas']!, '--max-gas');
const maxFee = whole(o['max-fee']!, '--max-fee');
const env = process.env;
try {
  const r = await deployGuard(
    httpRequest(env.LK_RPC ?? 'https://atlantic.dplabs-internal.com', { timeoutMs: 30_000 }),
    key!,
    {
      registry: addr(env.LK_REGISTRY ?? '0x6971878d08a820dcd2ac83a879752788ade4f6c5', 'LK_REGISTRY'),
      guard: o.guard ? addr(o.guard, '--guard') : undefined,
      app: addr(o.app, '--app'),
      call: o.call!,
      maxGas,
      allow: o.allow ? o.allow.split(',').map((a) => addr(a.trim(), '--allow')) : [],
      limits: defaultLimits(maxGas, maxFee),
      vaultMaxGasPrice: o['vault-max-gas-price'] ? whole(o['vault-max-gas-price'], '--vault-max-gas-price') : maxFee,
      fund: whole(o.fund!, '--fund'),
      voucherSigner: o['voucher-signer'] ? addr(o['voucher-signer'], '--voucher-signer') : undefined,
    },
    { log: (s) => console.log(s), expectedChainId: BigInt(env.LK_CHAIN_ID ?? '688689') },
  );
  writeFileSync(o.out!, JSON.stringify(r, null, 2) + '\n');
  console.log(`guard ${r.guard} (owner ${r.owner}); details in ${o.out}`);
} catch (e) {
  fail((e as Error).message);
}
