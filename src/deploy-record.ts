/**
 * The record a deployment keeps of its own transactions, and the checks a resumed run makes first, so that
 * an interrupted run never loses the hash of a transaction it sent and never sends one twice.
 */
import { keccak256, type Address, type Hex } from 'viem';
import type { RawRequest } from './rpc.ts';

export interface DeployStep {
  step: string;
  tx?: Hex;
  skipped?: boolean;
}

export interface DeployRecord {
  sponsor?: Address;
  steps?: DeployStep[];
  /** Only while a step is under way: the transaction that was sent and has no receipt yet. */
  sent?: { step: string; tx: Hex };
  /** The transaction an interrupted run was waiting for, when it turned out to have reverted. */
  reverted?: Hex;
}

/** The steps of a resumed run, with the hashes an earlier record has for the steps that were already done. */
export function keepHashes(saved: unknown, steps: DeployStep[], reverted?: Hex): DeployStep[] {
  const rec = (saved ?? {}) as DeployRecord;
  const name = (s: string) => s.replace(/ \(granted; .*\)$/, '').replace(/^fund .*/, 'fund');
  const old = (Array.isArray(rec.steps) ? rec.steps : []).filter((x) => x?.tx && typeof x.step === 'string');
  // The interrupted step counts too, unless it was sent again (its first transaction then reverted).
  const sent = rec.sent;
  if (sent?.tx && sent.tx !== reverted && typeof sent.step === 'string' && !steps.some((s) => s.tx && name(s.step) === name(sent.step))) old.push(sent);
  const out = steps.map((s) => {
    const tx = s.tx ?? old.find((x) => name(x.step) === name(s.step))?.tx;
    return tx ? { step: s.step, tx, ...(s.skipped ? { skipped: s.skipped } : {}) } : s;
  });
  // Earlier transactions without a step in this run: not reached yet, needless now, or done once more.
  return [...out, ...old.filter((x) => !out.some((s) => s.tx === x.tx)).map(({ step, tx }) => ({ step, tx }))];
}

/** A record belongs to one sponsor: resuming it for another would mix the two deployments. */
export function requireSameSponsor(saved: unknown, sponsor: Address) {
  const was = (saved as DeployRecord | null)?.sponsor;
  if (typeof was === 'string' && was.toLowerCase() !== sponsor.toLowerCase()) throw new Error(`the deployment record is for another deployment: it records sponsor ${was}, not ${sponsor}; choose another --out`);
}

/** The transaction a saved, interrupted run was still waiting for; undefined when there is none. */
export function sentIn(saved: unknown): Hex | undefined {
  const tx = (saved as DeployRecord | null)?.sent?.tx;
  return typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx) ? tx : undefined;
}

/**
 * Sends for a deployment. A send whose response was lost (timeout, dropped connection) is retried by the
 * transport; the node then answers "already known" or "nonce too low" although it has the transaction. If it
 * knows the hash of these exact bytes, the send succeeded. If nobody can tell, `onLost` records the hash.
 */
export const deploySend = (req: RawRequest, onLost: (tx: Hex) => void): RawRequest => async (method, params) => {
  try {
    return await req(method, params);
  } catch (e) {
    if (method !== 'eth_sendRawTransaction') throw e;
    const hash = keccak256(params[0] as Hex);
    const known = await req('eth_getTransactionByHash', [hash]).then((tx) => !!tx, () => undefined); // undefined: could not ask
    if (known) return hash;
    if (known === false && typeof (e as { code?: unknown }).code === 'number') throw e; // the node answered and refused it
    onLost(hash);
    throw new Error(`transaction ${hash} may have been sent, but the RPC could not confirm it (${(e as Error).message}); check it on the explorer before running this again`);
  }
};

/**
 * Run before anything is sent. A transaction of an earlier run that is sent but not mined yet is invisible to
 * the on-chain state checks, so this run would send it again: a second sponsor, or a second funding. The
 * recorded hash is checked first: it does not depend on the node counting its pending transactions.
 * Returns the recorded transaction when it reverted. `sponsor`: the one being resumed, when the recorded
 * transaction could be its deployment.
 */
export async function checkResume(req: RawRequest, owner: Address, o: { sent?: Hex; sponsor?: Address; log: (s: string) => void }): Promise<Hex | undefined> {
  let reverted: Hex | undefined;
  if (o.sent) {
    const rc = (await req('eth_getTransactionReceipt', [o.sent])) as { status?: string; contractAddress?: string | null } | null;
    if (!rc) {
      throw new Error(`transaction ${o.sent} of the interrupted run is unconfirmed; check it on the explorer and run this again once it is mined. Only if the explorer shows that it was dropped, delete the deployment record first`);
    }
    if (rc.status === '0x0') {
      reverted = o.sent;
      o.log(`transaction ${o.sent} of the interrupted run reverted; its step is checked again`);
    } else if (rc.contractAddress && o.sponsor) requireSameSponsor({ sponsor: rc.contractAddress }, o.sponsor);
  }
  const [mined, pending] = (await Promise.all(['latest', 'pending'].map((block) => req('eth_getTransactionCount', [owner, block])))) as string[];
  const waiting = BigInt(pending) - BigInt(mined);
  if (waiting > 0n) throw new Error(`the deployer ${owner} has ${waiting} unconfirmed transaction(s); wait until they are mined, then run this again`);
  return reverted;
}
