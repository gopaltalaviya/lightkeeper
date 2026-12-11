/**
 * Read-only: report the health of one or more sponsor pools. Needs no key.
 *
 *   npx tsx examples/watch-sponsor.ts 0x78e4F60a08118F57b63f063bAC296cC38a4adA66
 *
 * In your own project, import from 'lightkeeper' instead of '../src/index.ts'.
 */
import { formatEther, type Address } from 'viem';
import { ATLANTIC, checkSponsor, httpRequest, rpcClient } from '../src/index.ts';

const sponsors = process.argv.slice(2) as Address[];
if (!sponsors.length) {
  console.error('usage: npx tsx examples/watch-sponsor.ts <sponsor...>');
  process.exit(1);
}

const rpc = rpcClient(httpRequest(process.env.LK_RPC ?? ATLANTIC.rpc));
let worst = 0;
for (const sponsor of sponsors) {
  const h = await checkSponsor(rpc, ATLANTIC.registry, sponsor, { warnHours: 48, criticalHours: 6 });
  const runway = h.runwayHours === null ? 'no spend seen' : `${h.runwayHours} h left`;
  console.log(`${h.status.toUpperCase().padEnd(8)} ${sponsor}  ${formatEther(BigInt(h.locked))} PROS locked, ${runway}`);
  for (const why of h.reasons) console.log(`         - ${why}`);
  worst = Math.max(worst, { ok: 0, warn: 1, critical: 2 }[h.status]);
}
process.exit(worst); // 0 ok, 1 warn, 2 critical: usable as a cron or CI check
