import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';

import { assertLiveInstance, openRun, readArgs, REPO_ROOT } from '../../scripts/catalog/prepare.mjs';

const runId = process.env.CATALOG_RUN_ID;
const identity = () => randomBytes(32).toString('hex');

async function registerAuthAccount(client: Client, accountId: string, providerId: 'feishu' | 'credential' = 'feishu') {
  const authUserId = randomUUID();
  const email = `${accountId}@${providerId === 'feishu' ? 'feishu.invalid' : 'example.invalid'}`;
  await client.query('SET LOCAL ROLE ice_p0_02_auth_runner');
  await client.query(
    `INSERT INTO p0_02_auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, '同名测试成员', $2, false, now(), now())`,
    [authUserId, email],
  );
  await client.query(
    `INSERT INTO p0_02_auth.account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, now(), now())`,
    [randomUUID(), accountId, providerId, authUserId],
  );
  await client.query('RESET ROLE');
  return authUserId;
}

async function readProfile(client: Client, authUserId: string) {
  const { rows } = await client.query<{ profileId: string; name: string; role: string; isActive: boolean }>(
    `SELECT p.id AS "profileId", p.display_name AS name, r.name AS role, p.is_active AS "isActive"
     FROM p0_02_meta.ice_auth_user_map m
     JOIN public.profiles p ON p.id = m.ice_user_id
     JOIN public.role r ON r.id = p.role_id
     WHERE m.auth_user_id = $1`,
    [authUserId],
  );
  return rows[0];
}

describe.skipIf(!runId)('Feishu system administrator preauthorization', () => {
  it('is restricted to the exact first-time Feishu identity and survives migration replay', async () => {
    const run = openRun(readArgs(['--run-id', runId!]));
    await assertLiveInstance(run);
    const client = new Client({
      host: run.instance.host,
      port: run.instance.port,
      database: run.instance.dbName,
      user: run.instance.bootstrapUser,
      password: run.instance.bootstrapPassword,
    });
    const migration = await readFile(path.join(REPO_ROOT, 'db/catalog/062_feishu_admin_preauthorizations.sql'), 'utf8');
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(migration);

      await client.query('SAVEPOINT before_unapproved_admin');
      const unapprovedProfile = randomUUID();
      await client.query('INSERT INTO auth.users (id) VALUES ($1)', [unapprovedProfile]);
      await client.query('SET LOCAL ROLE ice_p0_02_owner');
      await expect(client.query(`INSERT INTO public.profiles (id, display_name, role_id, is_active)
        VALUES ($1, '未授权管理员', (SELECT id FROM public.role WHERE name = 'admin'), true)`, [unapprovedProfile],
      )).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT before_unapproved_admin');

      const existingIdentity = identity();
      const existingAuthUser = await registerAuthAccount(client, existingIdentity);
      const approvedIdentity = identity();
      await client.query(
        'INSERT INTO p0_02_meta.feishu_admin_preauthorization (account_id) VALUES ($1), ($2)',
        [approvedIdentity, existingIdentity],
      );

      const credentialAuthUser = await registerAuthAccount(client, approvedIdentity, 'credential');
      expect(await readProfile(client, credentialAuthUser)).toBeUndefined();

      await client.query('SAVEPOINT before_feishu_signup');
      const rolledBackAuthUser = await registerAuthAccount(client, approvedIdentity);
      expect(await readProfile(client, rolledBackAuthUser)).toMatchObject({ role: 'admin', isActive: true });
      await client.query('ROLLBACK TO SAVEPOINT before_feishu_signup');
      expect(await readProfile(client, rolledBackAuthUser)).toBeUndefined();

      const approvedAuthUser = await registerAuthAccount(client, approvedIdentity);
      const sameNameAuthUser = await registerAuthAccount(client, identity());
      const approvedProfile = await readProfile(client, approvedAuthUser);
      expect(approvedProfile).toMatchObject({ name: '同名测试成员', role: 'admin', isActive: true });
      expect(await readProfile(client, sameNameAuthUser)).toMatchObject({ name: '同名测试成员', role: 'operator', isActive: true });
      expect(await readProfile(client, existingAuthUser)).toMatchObject({ role: 'operator', isActive: true });
      await client.query('SET LOCAL ROLE ice_p0_02_app_runner');
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [approvedProfile!.profileId]);
      await expect(client.query('SELECT catalog.read_access_roles()')).resolves.toBeDefined();
      await client.query('RESET ROLE');

      await client.query(migration);
      const { rows } = await client.query(
        `SELECT account_id, granted_profile_id, granted_at IS NOT NULL AS granted
         FROM p0_02_meta.feishu_admin_preauthorization WHERE account_id = ANY($1::text[])`,
        [[approvedIdentity, existingIdentity]],
      );
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([
        { account_id: approvedIdentity, granted_profile_id: approvedProfile!.profileId, granted: true },
        { account_id: existingIdentity, granted_profile_id: null, granted: false },
      ]));
      const { rows: [grants] } = await client.query(
        `SELECT
           has_table_privilege('ice_p0_02_app_runner', 'p0_02_meta.feishu_admin_preauthorization', 'SELECT, INSERT, UPDATE, DELETE') AS app,
           has_table_privilege('ice_p0_02_auth_runner', 'p0_02_meta.feishu_admin_preauthorization', 'SELECT, INSERT, UPDATE, DELETE') AS auth,
           has_table_privilege('ice_p0_02_sync_runner', 'p0_02_meta.feishu_admin_preauthorization', 'SELECT, INSERT, UPDATE, DELETE') AS sync`,
      );
      expect(grants).toEqual({ app: false, auth: false, sync: false });
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    }
  });
});
