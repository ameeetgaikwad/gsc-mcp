import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { decrypt, encrypt } from '../crypto.js';

/** Raw row storage. Values are opaque strings (already encrypted). */
export interface RawStore {
  init(): Promise<void>;
  get(ns: string, key: string): Promise<string | undefined>;
  set(ns: string, key: string, value: string, expiresAt: number | null, group: string | null): Promise<void>;
  /** Atomically read and delete. Used for single-use values like auth codes. */
  take(ns: string, key: string): Promise<string | undefined>;
  delete(ns: string, key: string): Promise<void>;
  deleteGroup(ns: string, group: string): Promise<void>;
  cleanup(): Promise<void>;
  close(): Promise<void>;
}

type Row = { value: string; expiresAt: number | null; group: string | null };

const now = () => Date.now();
const live = (r: Row | undefined) => (r && (r.expiresAt === null || r.expiresAt > now()) ? r : undefined);

/** In-memory store, optionally persisted to a JSON file (use a Railway volume for DATA_DIR). */
export class FileRawStore implements RawStore {
  private data = new Map<string, Row>();
  private writing: Promise<void> = Promise.resolve();
  constructor(private readonly filePath: string | null) {}

  private k(ns: string, key: string) {
    return `${ns}\u0000${key}`;
  }

  async init() {
    if (!this.filePath) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const obj = JSON.parse(raw) as Record<string, Row>;
      this.data = new Map(Object.entries(obj));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private persist(): Promise<void> {
    if (!this.filePath) return Promise.resolve();
    const file = this.filePath;
    const snapshot = JSON.stringify(Object.fromEntries(this.data));
    this.writing = this.writing.then(async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, file);
    });
    return this.writing;
  }

  async get(ns: string, key: string) {
    return live(this.data.get(this.k(ns, key)))?.value;
  }
  async set(ns: string, key: string, value: string, expiresAt: number | null, group: string | null) {
    this.data.set(this.k(ns, key), { value, expiresAt, group });
    await this.persist();
  }
  async take(ns: string, key: string) {
    const k = this.k(ns, key);
    const row = live(this.data.get(k));
    if (!this.data.delete(k)) return undefined;
    await this.persist();
    return row?.value;
  }
  async delete(ns: string, key: string) {
    if (this.data.delete(this.k(ns, key))) await this.persist();
  }
  async deleteGroup(ns: string, group: string) {
    let changed = false;
    for (const [k, row] of this.data) {
      if (k.startsWith(`${ns}\u0000`) && row.group === group) {
        this.data.delete(k);
        changed = true;
      }
    }
    if (changed) await this.persist();
  }
  async cleanup() {
    let changed = false;
    for (const [k, row] of this.data) {
      if (!live(row)) {
        this.data.delete(k);
        changed = true;
      }
    }
    if (changed) await this.persist();
  }
  async close() {
    await this.writing;
  }
}

export class PgRawStore implements RawStore {
  private pool: pg.Pool;
  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 5 });
    // Never log query values; only the message.
    this.pool.on('error', err => console.error('[db] pool error:', err.message));
  }
  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS gsc_mcp_kv (
        ns TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        grp TEXT,
        expires_at TIMESTAMPTZ,
        PRIMARY KEY (ns, key)
      );
      CREATE INDEX IF NOT EXISTS gsc_mcp_kv_grp ON gsc_mcp_kv (ns, grp);
      CREATE INDEX IF NOT EXISTS gsc_mcp_kv_exp ON gsc_mcp_kv (expires_at);
    `);
  }
  async get(ns: string, key: string) {
    const r = await this.pool.query<{ value: string }>(
      'SELECT value FROM gsc_mcp_kv WHERE ns=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > now())',
      [ns, key]
    );
    return r.rows[0]?.value;
  }
  async set(ns: string, key: string, value: string, expiresAt: number | null, group: string | null) {
    await this.pool.query(
      `INSERT INTO gsc_mcp_kv (ns, key, value, grp, expires_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (ns, key) DO UPDATE SET value=EXCLUDED.value, grp=EXCLUDED.grp, expires_at=EXCLUDED.expires_at`,
      [ns, key, value, group, expiresAt === null ? null : new Date(expiresAt)]
    );
  }
  async take(ns: string, key: string) {
    const r = await this.pool.query<{ value: string; live: boolean }>(
      'DELETE FROM gsc_mcp_kv WHERE ns=$1 AND key=$2 RETURNING value, (expires_at IS NULL OR expires_at > now()) AS live',
      [ns, key]
    );
    const row = r.rows[0];
    return row && row.live ? row.value : undefined;
  }
  async delete(ns: string, key: string) {
    await this.pool.query('DELETE FROM gsc_mcp_kv WHERE ns=$1 AND key=$2', [ns, key]);
  }
  async deleteGroup(ns: string, group: string) {
    await this.pool.query('DELETE FROM gsc_mcp_kv WHERE ns=$1 AND grp=$2', [ns, group]);
  }
  async cleanup() {
    await this.pool.query('DELETE FROM gsc_mcp_kv WHERE expires_at IS NOT NULL AND expires_at <= now()');
  }
  async close() {
    await this.pool.end();
  }
}

/** Typed JSON store that encrypts every value with AES-256-GCM, bound to its (ns, key) slot. */
export class Store {
  constructor(
    private readonly raw: RawStore,
    private readonly key: Buffer
  ) {}

  init() {
    return this.raw.init();
  }
  close() {
    return this.raw.close();
  }
  cleanup() {
    return this.raw.cleanup();
  }

  private aad(ns: string, key: string) {
    return `gsc-mcp:${ns}:${key}`;
  }
  private open<T>(ns: string, key: string, value: string | undefined): T | undefined {
    if (value === undefined) return undefined;
    try {
      return JSON.parse(decrypt(this.key, value, this.aad(ns, key))) as T;
    } catch {
      // Wrong key or tampered row: treat as missing.
      return undefined;
    }
  }

  async get<T>(ns: string, key: string): Promise<T | undefined> {
    return this.open<T>(ns, key, await this.raw.get(ns, key));
  }
  async take<T>(ns: string, key: string): Promise<T | undefined> {
    return this.open<T>(ns, key, await this.raw.take(ns, key));
  }
  async set(ns: string, key: string, value: unknown, opts: { ttlSeconds?: number; group?: string } = {}) {
    const expiresAt = opts.ttlSeconds ? now() + opts.ttlSeconds * 1000 : null;
    await this.raw.set(ns, key, encrypt(this.key, JSON.stringify(value), this.aad(ns, key)), expiresAt, opts.group ?? null);
  }
  delete(ns: string, key: string) {
    return this.raw.delete(ns, key);
  }
  deleteGroup(ns: string, group: string) {
    return this.raw.deleteGroup(ns, group);
  }
}

export function createStore(opts: { databaseUrl?: string; dataDir?: string | null; key: Buffer }): { store: Store; kind: string } {
  if (opts.databaseUrl) {
    return { store: new Store(new PgRawStore(opts.databaseUrl), opts.key), kind: 'postgres' };
  }
  const file = opts.dataDir ? path.join(opts.dataDir, 'gsc-mcp-store.json') : null;
  return { store: new Store(new FileRawStore(file), opts.key), kind: file ? 'file' : 'memory' };
}
