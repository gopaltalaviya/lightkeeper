import { parseAbi } from 'viem';

/** ISponsor + PaymentContext, per the Sponsored Transactions EIP draft. Selector of willPay: 0x1e0cf379. */
export const sponsorAbi = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'struct PaymentContext { uint256 chainId; address sender; uint64 nonce; uint64 gasLimit; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; Call[] calls; bytes payerData; }',
  'function willPay(PaymentContext ctx) returns (bool willing)',
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
  'function registry() view returns (address)',
  'function lockedBalance() view returns (uint256)',
]);

/** SponsorRegistry functions observed on Pharos Atlantic (selectors resolved from deployed bytecode). */
export const registryAbi = parseAbi([
  'function lockedBalanceOf(address payer) view returns (uint256)',
  // Atlantic returns two words: the pending exit and the first block it can be claimed in
  'function withdrawalOf(address payer) view returns (uint256 amount, uint256 readyBlock)',
  'function getWithdrawDelayBlocks() view returns (uint256)',
  'function maxGasPriceOf(address payer) view returns (uint256)',
  'function lock() payable',
  'function lockFor(address payer) payable',
  'function paused() view returns (bool)',
]);

export const ISPONSOR_INTERFACE_ID = '0x1e0cf379' as const;
