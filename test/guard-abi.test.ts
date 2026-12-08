import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toFunctionSignature } from 'viem';

type AbiError = { type: string; name: string; inputs: readonly { type: string; name?: string }[] };
import { guardErrorHelp, guardErrorsAbi } from '../src/guard-abi.ts';

const artifact = 'contracts/out/GuardedSponsor.sol/GuardedSponsor.json';

describe('GuardedSponsor ABI in the SDK', () => {
  it.skipIf(!existsSync(artifact))('lists exactly the errors of the compiled contract', () => {
    const compiled = (JSON.parse(readFileSync(artifact, 'utf8')).abi as AbiError[]).filter((e) => e.type === 'error');
    const sig = (e: AbiError) => toFunctionSignature({ ...e, type: 'function', outputs: [], stateMutability: 'pure' } as never);
    expect(guardErrorsAbi.map((e) => sig(e as AbiError)).sort()).toEqual(compiled.map(sig).sort());
  });

  it('explains every error', () => {
    for (const e of guardErrorsAbi) expect(guardErrorHelp[e.name], e.name).toBeTruthy();
  });
});
