import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { Client } from 'pg';
import { OrbitError } from '../src/error.ts';
import { checkVersion, migrate, SCHEMA_VERSION } from '../src/vault_pg.ts';

// P6.7 D6, L5. These need a real database: RIFT_SUPABASE (the DSN) and ORBIT_VAULT_TEST_CA (the CA file that signed its
// certificate). Run: ORBIT_VAULT_TEST_CA=<path> node --env-file=.env --test test/vault_pg.test.ts. Each test uses its own schema,
// dropped afterwards, so the orbit schema is never touched.
const dsn = process.env.RIFT_SUPABASE;
const caFile = process.env.ORBIT_VAULT_TEST_CA;
const live = dsn !== undefined && caFile !== undefined;
const fail = (where: string) => (e: unknown) => e instanceof OrbitError && e.where === where;

describe('the vault Postgres schema (P6.7 D6, L5)', { skip: live ? false : 'set RIFT_SUPABASE and ORBIT_VAULT_TEST_CA to run' }, () => {
  const schemas: string[] = [];
  const fresh = () => {
    const s = `orbit_test_${randomBytes(6).toString('hex')}`;
    schemas.push(s);
    return s;
  };
  const connect = async (): Promise<Client> => {
    const c = new Client({ connectionString: dsn, ssl: { ca: readFileSync(caFile ?? '', 'utf8'), rejectUnauthorized: true } });
    await c.connect();
    return c;
  };

  after(async () => {
    if (!live || schemas.length === 0) return;
    const c = await connect();
    try {
      for (const s of schemas) await c.query(`drop schema if exists "${s}" cascade`);
    } finally {
      await c.end();
    }
  });

  it('migrate brings a new schema to the current version, and a second run changes nothing', async () => {
    const s = fresh();
    assert.equal(await migrate(dsn ?? '', caFile ?? '', s), SCHEMA_VERSION);
    assert.equal(await migrate(dsn ?? '', caFile ?? '', s), SCHEMA_VERSION);
    await checkVersion(dsn ?? '', caFile ?? '', s);
  });

  it('two migrations started at once both finish at the current version (the transaction lock queues them)', async () => {
    const s = fresh();
    const results = await Promise.all([migrate(dsn ?? '', caFile ?? '', s), migrate(dsn ?? '', caFile ?? '', s)]);
    assert.deepEqual(results, [SCHEMA_VERSION, SCHEMA_VERSION]);
  });

  it('serve and run refuse a schema that was never migrated (config, exit 2)', async () => {
    await assert.rejects(checkVersion(dsn ?? '', caFile ?? '', fresh()), fail('config'));
  });

  it('a schema written by a newer Orbit is refused, never downgraded (L5)', async () => {
    const s = fresh();
    await migrate(dsn ?? '', caFile ?? '', s);
    const c = await connect();
    try {
      await c.query(`update "${s}".schema_version set version = $1`, [SCHEMA_VERSION + 1]);
    } finally {
      await c.end();
    }
    await assert.rejects(migrate(dsn ?? '', caFile ?? '', s), fail('config'));
    await assert.rejects(checkVersion(dsn ?? '', caFile ?? '', s), fail('config'));
  });

  it('the schema refuses a reason that does not fit its status, a blob too short for nonce, tag and data, and a second account for the same grant', async () => {
    const s = fresh();
    await migrate(dsn ?? '', caFile ?? '', s);
    const c = await connect();
    const insert = (id: string, subject: string, status: string, reason: string | null, blob: Buffer) =>
      c.query(
        `insert into "${s}".accounts (id, integration, owner, subject_id, subject_label, status, reason, key_id, token_blob, version)
         values ($1, 'drive', 'org_42:user_7', $2, 'person@example.test', $3, $4, 'k1', $5, 1)`,
        [id, subject, status, reason, blob],
      );
    const blob = Buffer.alloc(64);
    try {
      await assert.rejects(insert('acct_a', 'perm-1', 'dead', null, blob), { code: '23514' }, 'dead needs a reason');
      await assert.rejects(insert('acct_a', 'perm-1', 'active', 'refused', blob), { code: '23514' }, 'active takes no reason');
      await assert.rejects(insert('acct_a', 'perm-1', 'active', null, Buffer.alloc(10)), { code: '23514' }, 'a blob holds nonce, tag and data');
      await insert('acct_a', 'perm-1', 'active', null, blob);
      await assert.rejects(insert('acct_b', 'perm-1', 'active', null, blob), { code: '23505' }, 'one grant per owner, integration and subject (P6.7 D3)');
    } finally {
      await c.end();
    }
  });
});
