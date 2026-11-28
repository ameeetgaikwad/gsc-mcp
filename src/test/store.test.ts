import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { FileRawStore, PgRawStore, Store, type RawStore } from '../store/index.js';

const backends: Array<[string, () => RawStore]> = [['memory', () => new FileRawStore(null)]];
if (process.env.TEST_DATABASE_URL) backends.push(['postgres', () => new PgRawStore(process.env.TEST_DATABASE_URL!)]);
else console.log('# TEST_DATABASE_URL not set: skipping the Postgres store test');

for (const [name, make] of backends) {
  test(`${name} store: encrypt, single use, expiry, groups`, async () => {
    const key = crypto.randomBytes(32);
    const raw = make();
    const store = new Store(raw, key);
    await store.init();
    const ns = `t${crypto.randomBytes(4).toString('hex')}`;

    await store.set(ns, 'a', { secret: 'hunter2' });
    assert.deepEqual(await store.get(ns, 'a'), { secret: 'hunter2' });
    const plain = await raw.get(ns, 'a');
    assert.ok(plain && !plain.includes('hunter2'), 'value is encrypted at rest');

    // Same ciphertext moved to another slot does not decrypt (bound by AAD).
    await raw.set(ns, 'b', plain!, null, null);
    assert.equal(await store.get(ns, 'b'), undefined);

    // Wrong key reads nothing.
    assert.equal(await new Store(raw, crypto.randomBytes(32)).get(ns, 'a'), undefined);

    assert.deepEqual(await store.take(ns, 'a'), { secret: 'hunter2' });
    assert.equal(await store.take(ns, 'a'), undefined, 'take is single use');

    await store.set(ns, 'short', 1, { ttlSeconds: 1 });
    await new Promise(r => setTimeout(r, 1100));
    assert.equal(await store.get(ns, 'short'), undefined, 'expired rows are not returned');

    await store.set(ns, 'g1', 1, { group: 'fam' });
    await store.set(ns, 'g2', 2, { group: 'fam' });
    await store.set(ns, 'g3', 3, { group: 'other' });
    await store.deleteGroup(ns, 'fam');
    assert.equal(await store.get(ns, 'g1'), undefined);
    assert.equal(await store.get(ns, 'g2'), undefined);
    assert.equal(await store.get(ns, 'g3'), 3);

    await store.cleanup();
    if (name === 'postgres') {
      const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
      await c.connect();
      await c.query('DELETE FROM gsc_mcp_kv WHERE ns=$1', [ns]);
      await c.end();
    }
    await store.close();
  });
}
