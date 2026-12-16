import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { defaultLimits, microPoolLimits, proofConfigFor, type DeployPlan, type DeployResult } from '../src/deploy.ts';

const A: Address = '0x00000000000000000000000000000000000000a1';
const B: Address = '0x00000000000000000000000000000000000000b1';
const C: Address = '0x00000000000000000000000000000000000000c1';
const GUARD: Address = '0x00000000000000000000000000000000000000d1';
const APP: Address = '0x00000000000000000000000000000000000000e1';

const plan = (o: Partial<DeployPlan> = {}): DeployPlan => ({
  registry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
  app: APP,
  call: 'function store(uint256 x)',
  maxGas: 200_000n,
  allow: [A, B],
  limits: defaultLimits(200_000n),
  vaultMaxGasPrice: 1_000_000_000n,
  fund: 0n,
  ...o,
});
const result: DeployResult = { guard: GUARD, app: APP, owner: A, steps: [] };

describe('proofConfigFor', () => {
  it("sends the proof at the guard's fee cap with no tip, so valid cases fit a cap below 2 x base fee", () => {
    const cfg = proofConfigFor(result, plan(), { A, B, C });
    expect(cfg).toMatchObject({ sponsor: GUARD, app: APP, maxFee: '1000000000', tip: '0', microPool: false });
  });

  it('follows a custom fee cap', () => {
    const cfg = proofConfigFor(result, plan({ limits: defaultLimits(200_000n, 3_000_000_000n) }), { A, B, C });
    expect(cfg.maxFee).toBe('3000000000');
  });
});

describe('micro-pool (bonus boundary C)', () => {
  it('fits exactly one request at the gas cap and fee cap: pool = sender cap = maxGas x maxFee, one call, 30-day period', () => {
    expect(microPoolLimits(200_000n, 1_000_000_000n)).toEqual({
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 0n,
      periodSeconds: 30 * 86_400,
      maxCallsPerPeriod: 1,
      maxWeiPerPeriod: 200_000n * 1_000_000_000n,
      cooldownBlocks: 0,
      poolWeiPerPeriod: 200_000n * 1_000_000_000n,
    });
  });

  it('writes a race proof config: microPool on, the race sent at the gas cap and the fee cap', () => {
    const p = plan({ limits: microPoolLimits(200_000n, 1_000_000_000n) });
    const cfg = proofConfigFor(result, p, { A, B, C }, { microPool: true });
    expect(cfg).toMatchObject({ microPool: true, raceGas: '200000', maxFee: '1000000000', tip: '0' });
  });

  it('a normal config does not run the race', () => {
    expect(proofConfigFor(result, plan(), { A, B, C })).not.toHaveProperty('raceGas');
  });
});

