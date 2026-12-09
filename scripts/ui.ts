/**
 * npm run ui [-- --port 4646] [--config proof.config.json] [--state proof-state.json]
 *
 * Starts the read-only Lightkeeper console on http://127.0.0.1:<port>. It relays read methods to LK_RPC
 * (default Pharos Atlantic) and shows the proof config and proof state of this checkout. No key is read.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createUiServer } from '../src/ui-server.ts';

const { values: o } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.LK_UI_PORT ?? '4646' },
    config: { type: 'string', default: 'proof.config.json' },
    state: { type: 'string', default: 'proof-state.json' },
  },
  strict: true,
});
const port = Number(o.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('--port must be a whole number from 1 to 65535');
  process.exit(1);
}
const env = process.env;
const server = createUiServer({
  root: resolve('.'),
  proofConfig: resolve(o.config!),
  proofState: resolve(o.state!),
  rpcUrl: env.LK_RPC ?? 'https://atlantic.dplabs-internal.com',
  registry: env.LK_REGISTRY ?? '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
  explorer: env.LK_EXPLORER ?? 'https://atlantic.pharosscan.xyz',
  chainId: Number(env.LK_CHAIN_ID ?? '688689'),
});
server.on('error', (e) => {
  console.error(`cannot start the console: ${e.message}`);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => console.log(`Lightkeeper console: http://127.0.0.1:${port}  (read-only; Ctrl+C to stop)`));
