import { describe, expect, it } from 'vitest';
import { keccak256, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decodeCheckPayment, decodeExplain, encodeCheckPayment, encodeExplain, decisionText } from '../src/decision.ts';
import { paymentContext } from '../src/preflight.ts';
import { signSponsoredTx, sponsoredTxHash, type SponsoredTxFields } from '../src/tx.ts';
import { replayMatches, renderWhy, whyTx } from '../src/why.ts';
import type { RawRequest } from '../src/rpc.ts';

const word = (n: bigint) => n.toString(16).padStart(64, '0');
const reply = (code: bigint, reserve: bigint, remaining: bigint) => `0x${word(code)}${word(reserve)}${word(remaining)}` as Hex;
const x = (n: bigint) => `0x${n.toString(16)}`;
const explainReply = (code: bigint, worst: bigint) => `0x${word(code)}${word(worst)}` as Hex;

const signer = privateKeyToAccount(keccak256(toHex('decision test')));
const SPONSOR: Address = '0xfa219f1493d5ee63cebc266327e40f0a299d431b';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const tx: SponsoredTxFields = {
  chainId: 688689n, nonce: 4n, maxPriorityFeePerGas: 0n, maxFeePerGas: 2_000_000_000n, gasLimit: 64_000n,
  to: APP, value: 0n, data: '0xa444f5e9', accessList: [], payer: SPONSOR, payerData: '0x',
};

describe('sponsor decision preview (checkPayment)', () => {
  it('decodes the decision, the reservation and the remaining budget', () => {
    const d = decodeCheckPayment(reply(5n, 0n, 1000n))!;
    expect(d).toMatchObject({ code: 5, name: 'WrongTarget', approved: false, reserveWei: 0n, remainingWei: 1000n });
    expect(decisionText(d)).toMatch(/WrongTarget: .*target/);
    expect(decodeCheckPayment(reply(0n, 128n, 1000n))).toMatchObject({ name: 'Approved', approved: true, reserveWei: 128n });
  });

  it('names an unknown code by its number instead of guessing', () => {
    expect(decodeCheckPayment(reply(42n, 0n, 0n))).toMatchObject({ code: 42, name: 'decision 42', approved: false });
  });

  it('does not read anything else as a decision: a bool, an empty reply, a code that is no enum', () => {
    expect(decodeCheckPayment(`0x${word(1n)}`)).toBeUndefined();
    expect(decodeCheckPayment('0x')).toBeUndefined();
    expect(decodeCheckPayment(undefined)).toBeUndefined();
    expect(decodeCheckPayment(reply(2n ** 200n, 0n, 0n))).toBeUndefined();
  });

  it('encodes the same context willPay receives', () => {
    const data = encodeCheckPayment(paymentContext(tx, signer.address));
    expect(data.slice(0, 10)).toBe('0xba6e0dc6');
    expect(data).toContain(signer.address.slice(2).toLowerCase());
  });
});

describe('QuotaSponsor decision preview (explain)', () => {
  it('decodes the reason and the worst-case reservation; the budget left is not part of the reply', () => {
    const d = decodeExplain(explainReply(10n, 600_000_000_000_000n))!;
    expect(d).toMatchObject({ code: 10, name: 'NoCallsLeft', approved: false, reserveWei: 600_000_000_000_000n, source: 'explain' });
    expect(d.remainingWei).toBeUndefined();
    expect(decisionText(d)).toMatch(/NoCallsLeft: .*no sponsored calls left/);
    expect(decodeExplain(explainReply(0n, 128n))).toMatchObject({ name: 'Ok', approved: true, reserveWei: 128n });
    for (const [code, name] of [[1n, 'Paused'], [7n, 'TargetNotAllowed'], [8n, 'GasCapExceeded'], [9n, 'FeeCapExceeded'], [11n, 'NoWeiLeft']] as const)
      expect(decodeExplain(explainReply(code, 0n))).toMatchObject({ name, approved: false });
  });

  it('does not read anything else as an explain decision', () => {
    expect(decodeExplain(`0x${word(1n)}`)).toBeUndefined();
    expect(decodeExplain(reply(0n, 1n, 2n))).toBeUndefined(); // a checkPayment reply is three words
    expect(decodeExplain(explainReply(2n ** 200n, 0n))).toBeUndefined();
    expect(decodeExplain('0x')).toBeUndefined();
    expect(decodeExplain(explainReply(42n, 0n))).toMatchObject({ code: 42, name: 'decision 42', approved: false });
  });

  it('encodes explain(PaymentContext) with the QuotaSponsor selector', () => {
    expect(encodeExplain(paymentContext(tx, signer.address)).slice(0, 10)).toBe('0x16e887a5');
  });

  it('marks a checkPayment decision with its source', () => {
    expect(decodeCheckPayment(reply(0n, 1n, 2n))).toMatchObject({ source: 'checkPayment' });
  });
});

/** A chain holding one mined sponsored tx from `signer`. */
async function world(o: { status: string; senderLoss: bigint; decision?: Hex; explain?: Hex; noRaw?: boolean; fullJson?: boolean }) {
  const raw = await signSponsoredTx(tx, signer);
  const hash = sponsoredTxHash(raw);
  const calls: { data: string; block: string }[] = [];
  const req: RawRequest = async (method, params) => {
    const p = params as unknown[];
    switch (method) {
      case 'eth_getTransactionReceipt':
        return p[0] === hash ? { status: o.status, blockNumber: '0x65', gasUsed: x(50_000n), effectiveGasPrice: x(10n ** 9n), transactionIndex: '0x0' } : null;
      case 'eth_getTransactionByHash':
        if (p[0] !== hash) return null;
        return o.fullJson
          ? { hash, from: signer.address, type: '0x53', payer: SPONSOR, payerData: '0x', chainId: x(tx.chainId), nonce: x(tx.nonce), gas: x(tx.gasLimit), maxFeePerGas: x(tx.maxFeePerGas), maxPriorityFeePerGas: '0x0', value: '0x0', input: tx.data, to: APP, accessList: [] }
          : { hash, from: signer.address, type: '0x53', payer: SPONSOR };
      case 'eth_getRawTransactionByHash':
        if (o.noRaw) throw new Error('method not found');
        return raw;
      case 'eth_getBalance':
        return x(10n ** 18n - (p[1] === '0x65' ? o.senderLoss : 0n));
      case 'eth_call': {
        const data = (p[0] as { data: string }).data;
        calls.push({ data, block: p[1] as string });
        if (data.startsWith('0x16e887a5')) {
          if (!o.explain) throw Object.assign(new Error('execution reverted'), { code: 3, data: '0x' });
          return o.explain;
        }
        if (!o.decision) throw Object.assign(new Error('execution reverted'), { code: 3, data: '0x' });
        return o.decision;
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  return { req, hash, calls };
}

const FEE = 50_000n * 10n ** 9n;

describe('lk why: explain a mined sponsored transaction', () => {
  it('a decline: the sender paid, with the reason replayed on the state before the block', async () => {
    const w = await world({ status: '0x0', senderLoss: FEE, decision: reply(9n, 128n, 0n) });
    const r = await whyTx(w.req, w.hash);
    expect(r).toMatchObject({ status: 'reverted', sponsored: true, paidBy: 'sender', verdict: 'declined', block: 101n, fee: FEE });
    expect(r.decision).toMatchObject({ name: 'InsufficientBudget' });
    expect(w.calls[0].block).toBe('0x64'); // N-1: the state the sponsor decided on
    const text = renderWhy(r);
    expect(text).toMatch(/declined by the sponsor/);
    expect(text).toMatch(/InsufficientBudget/);
    expect(text).toMatch(/sender paid 50000000000000 wei/);
  });

  it('an app revert: the sponsor paid and the quota was used', async () => {
    const w = await world({ status: '0x0', senderLoss: 0n, decision: reply(0n, 128n, 1000n) });
    const r = await whyTx(w.req, w.hash);
    expect(r).toMatchObject({ paidBy: 'sponsor', verdict: 'app-reverted' });
    expect(renderWhy(r)).toMatch(/app call reverted.*sponsor paid/);
  });

  it('a success paid by the sponsor', async () => {
    const w = await world({ status: '0x1', senderLoss: 0n });
    expect(await whyTx(w.req, w.hash)).toMatchObject({ status: 'success', paidBy: 'sponsor', verdict: 'sponsored' });
  });

  it('does not guess when the balance moved by something other than 0 or the fee', async () => {
    const w = await world({ status: '0x0', senderLoss: 7n, decision: reply(0n, 128n, 1000n) });
    const r = await whyTx(w.req, w.hash);
    expect(r).toMatchObject({ paidBy: 'unclear', verdict: 'unclear' });
    expect(renderWhy(r)).toMatch(/not established/);
  });

  it('still reports who paid when the sponsor has no checkPayment or the raw tx is unavailable', async () => {
    const a = await whyTx((await world({ status: '0x0', senderLoss: FEE })).req, (await world({ status: '0x0', senderLoss: FEE })).hash);
    expect(a).toMatchObject({ verdict: 'declined' });
    expect(a.decision).toBeUndefined();
    expect(renderWhy(a)).toMatch(/no decision preview \(checkPayment or explain\)/);
    const w = await world({ status: '0x0', senderLoss: FEE, decision: reply(9n, 0n, 0n), noRaw: true });
    const b = await whyTx(w.req, w.hash);
    expect(b).toMatchObject({ verdict: 'declined' });
    expect(b.decision).toBeUndefined();
  });

  it('replays from the fields in the node JSON when the node serves no raw transaction', async () => {
    const w = await world({ status: '0x0', senderLoss: FEE, decision: reply(5n, 0n, 1000n), noRaw: true, fullJson: true });
    const r = await whyTx(w.req, w.hash);
    expect(r.decision).toMatchObject({ name: 'WrongTarget' });
    // the replayed context is the one built from the signed transaction itself
    expect(w.calls[0].data).toBe(encodeCheckPayment(paymentContext(tx, signer.address)));
  });

  it('falls back to explain() for a sponsor without checkPayment (QuotaSponsor)', async () => {
    const w = await world({ status: '0x0', senderLoss: FEE, explain: explainReply(10n, 600n), fullJson: true });
    const r = await whyTx(w.req, w.hash);
    expect(r).toMatchObject({ verdict: 'declined', replayAgrees: true, decisionBlock: 100n });
    expect(r.decision).toMatchObject({ name: 'NoCallsLeft', source: 'explain' });
    const text = renderWhy(r);
    expect(text).toMatch(/sponsor's rule \(explain replayed on block 100\): NoCallsLeft/);
    expect(text).not.toMatch(/budget of/);
    expect(w.calls.map((c) => c.data.slice(0, 10))).toEqual(['0xba6e0dc6', '0x16e887a5']);
  });

  it('labels the replay with its block and says whether it agrees with the chain', async () => {
    const agree = await world({ status: '0x0', senderLoss: FEE, decision: reply(9n, 128n, 0n), fullJson: true });
    expect(await whyTx(agree.req, agree.hash)).toMatchObject({ decisionBlock: 100n, replayAgrees: true });
    // declined on-chain, but the state before the block would have approved: an earlier tx in the block changed it
    const differ = await world({ status: '0x0', senderLoss: FEE, decision: reply(0n, 128n, 1000n), fullJson: true });
    const r = await whyTx(differ.req, differ.hash);
    expect(r).toMatchObject({ verdict: 'declined', replayAgrees: false });
    expect(replayMatches('sender-paid', 'sender', true)).toBe(false); // the sponsor would have paid, yet the sender did
    expect(replayMatches('sponsored', 'sponsor', true)).toBe(true);
    expect(replayMatches('unclear', 'unclear', true)).toBeUndefined();
    expect(renderWhy(r)).toMatch(/replay disagrees/);
  });

  it('a successful call that moves value: the value is the sender\'s own money, not gas', async () => {
    const VALUE = 5n;
    const withValue = async (loss: bigint) => {
      const w = await world({ status: '0x1', senderLoss: loss });
      const req: RawRequest = async (m, p) => (m === 'eth_getTransactionByHash' ? { ...((await w.req(m, p)) as object), value: x(VALUE) } : w.req(m, p));
      return whyTx(req, w.hash);
    };
    expect(await withValue(VALUE)).toMatchObject({ paidBy: 'sponsor', verdict: 'sponsored' });
    expect(await withValue(VALUE + FEE)).toMatchObject({ paidBy: 'sender', verdict: 'sender-paid' });
    expect(await withValue(0n)).toMatchObject({ verdict: 'unclear' });
  });

  it('with no fee in the receipt the payer cannot be told: unclear, never "sponsor paid 0"', async () => {
    const w = await world({ status: '0x0', senderLoss: 0n });
    const req: RawRequest = async (m, p) => (m === 'eth_getTransactionReceipt' ? { ...((await w.req(m, p)) as object), effectiveGasPrice: undefined } : w.req(m, p));
    expect(await whyTx(req, w.hash)).toMatchObject({ paidBy: 'unclear', verdict: 'unclear' });
  });

  it('an ordinary transaction is reported as self-paid', async () => {
    const w = await world({ status: '0x1', senderLoss: FEE });
    const req: RawRequest = async (m, p) => (m === 'eth_getTransactionByHash' ? { ...((await w.req(m, p)) as object), type: '0x2' } : w.req(m, p));
    expect(await whyTx(req, w.hash)).toMatchObject({ sponsored: false, paidBy: 'sender', verdict: 'self-paid' });
  });

  it('says so when the hash is not mined', async () => {
    const w = await world({ status: '0x1', senderLoss: 0n });
    await expect(whyTx(w.req, keccak256('0x01'))).rejects.toThrow(/not mined/);
  });
});
