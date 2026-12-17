/**
 * Stateful WOTS+ keystore. A WOTS+ key is one-time: signing two different messages with the same leaf
 * lets anyone forge signatures for that leaf. The contract rejects a second use on-chain, but the key
 * is already leaked by then, so the signer itself must never reuse a leaf. This keystore guarantees it:
 *
 *  - every leaf is reserved in the state file (write temp, fsync, rename) BEFORE a signature exists,
 *    so a crash can waste a leaf but never reuse one;
 *  - reservations take an exclusive lock file, so two processes cannot hand out the same leaf;
 *  - the state file is created once, exclusively (`create`); `open` refuses a missing file, because
 *    recreating it would restart at leaf 0 and reuse keys (restore it from backup instead);
 *  - the state file is bound to the tree root and is never silently reset if unreadable;
 *  - the state file holds no secret: the seed comes from the caller (e.g. an environment variable).
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Address, Hex } from 'viem';
import { WotsTree, type WotsSignature } from './wots.ts';
import { buildWotsPayerData, validateVoucher, voucherDigest, type GuardDomain, type Voucher } from '../voucher.ts';
import type { SponsoredTxFields } from '../tx.ts';

interface StateFile {
  version: 1;
  root: Hex;
  height: number;
  used: number[];
}

export interface KeystoreStatus {
  root: Hex;
  pubSeed: Hex;
  height: number;
  used: number;
  capacity: number;
  remaining: number;
  /** True from 80% use: rotate to a fresh tree (keep one leaf to sign the rotation itself). */
  warn: boolean;
}

export class WotsKeystore {
  private held = false;

  private constructor(
    private readonly path: string,
    private readonly tree: WotsTree,
  ) {}

  /** Creates the state file for a new key. Never overwrites an existing one. */
  static create(path: string, seed: Hex, height: number): WotsKeystore {
    const ks = new WotsKeystore(path, new WotsTree(seed, height));
    let fd: number;
    try {
      fd = openSync(path, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`keystore state ${path} already exists; refusing to overwrite it`);
      throw e;
    }
    try {
      writeSync(fd, JSON.stringify({ version: 1, root: ks.root, height, used: [] } satisfies StateFile, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return ks;
  }

  /** Opens the state for `seed`/`height`. Refuses a missing state file or one for a different tree. */
  static open(path: string, seed: Hex, height: number): WotsKeystore {
    if (!existsSync(path)) {
      throw new Error(`keystore state ${path} is missing; restore it from backup. Starting over would reuse one-time keys, and so would a backup older than the last use`);
    }
    const ks = new WotsKeystore(path, new WotsTree(seed, height));
    ks.read();
    return ks;
  }

  get root(): Hex {
    return this.tree.root;
  }

  get pubSeed(): Hex {
    return this.tree.pubSeed;
  }

  get height(): number {
    return this.tree.height;
  }

  status(): KeystoreStatus {
    const used = this.read().length;
    const capacity = this.tree.capacity;
    return {
      root: this.root,
      pubSeed: this.pubSeed,
      height: this.height,
      used,
      capacity,
      remaining: capacity - used,
      warn: used * 5 >= capacity * 4,
    };
  }

  /** Takes the exclusive lock; returns the release function. */
  lock(): () => void {
    const lockPath = `${this.path}.lock`;
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let holder = 'unknown';
      try {
        const l = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; since: string };
        holder = `pid ${l.pid} since ${l.since}`;
      } catch {
        /* unreadable lock: report it as unknown */
      }
      throw new Error(`keystore is locked by ${holder} (${lockPath}); delete the lock only if that process is no longer running`);
    }
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
    } finally {
      closeSync(fd);
    }
    this.held = true;
    return () => {
      this.held = false;
      rmSync(`${this.path}.lock`, { force: true });
    };
  }

  /** Durably marks the lowest unused leaf as used and returns it. */
  reserve(): number {
    const release = this.held ? () => {} : this.lock();
    try {
      const used = new Set(this.read()); // re-read: another process may have reserved since open
      let leaf = -1;
      for (let i = 0; i < this.tree.capacity; i++) {
        if (!used.has(i)) {
          leaf = i;
          break;
        }
      }
      if (leaf < 0) throw new Error('all one-time keys used; rotate to a new root');
      this.write([...used, leaf].sort((a, b) => a - b));
      return leaf;
    } finally {
      release();
    }
  }

  /** Reserves a leaf, then signs `msg` with it. */
  sign(msg: Hex): WotsSignature {
    return this.tree.sign(this.reserve(), msg);
  }

  /** Reserves a leaf and returns GuardedSponsor payerData (scheme 2) for this tx and voucher. */
  signVoucher(domain: GuardDomain, tx: SponsoredTxFields, sender: Address, v: Voucher): Hex {
    // Validate everything that could throw before a one-time key is reserved, so bad input never burns one.
    validateVoucher(v);
    voucherDigest(domain, tx, sender, { ...v, nonce: 0n });
    return buildWotsPayerData(domain, tx, sender, v, this.tree, this.reserve());
  }

  private read(): number[] {
    let s: StateFile;
    try {
      s = JSON.parse(readFileSync(this.path, 'utf8')) as StateFile;
    } catch (e) {
      throw new Error(`keystore state ${this.path} is corrupt or unreadable (${(e as Error).message}); restore it from backup, never reset it`);
    }
    if (s.version !== 1 || !Array.isArray(s.used) || s.used.some((x) => !Number.isInteger(x) || x < 0)) {
      throw new Error(`keystore state ${this.path} is corrupt`);
    }
    if (s.root?.toLowerCase() !== this.tree.root.toLowerCase() || s.height !== this.tree.height) {
      throw new Error(`keystore state ${this.path} belongs to a different key or tree (root ${s.root})`);
    }
    return s.used;
  }

  private write(used: number[]): void {
    const body: StateFile = { version: 1, root: this.tree.root, height: this.tree.height, used };
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, JSON.stringify(body, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    try {
      // make the rename itself durable (POSIX); not supported for directories on Windows
      const d = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(d);
      } finally {
        closeSync(d);
      }
    } catch {
      /* best effort */
    }
  }
}
