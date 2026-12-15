import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { hashPassword } from 'better-auth/crypto';
import pg from 'pg';
import { z } from 'zod';

const credentials = z.object({
  phone: z.string().regex(/^1[3-9][0-9]{9}$/),
  password: z.string().min(8).max(128),
  profileId: z.guid().optional(),
  displayName: z.string().trim().min(1).max(60).default('管理员'),
});

async function configurePhoneAdmin() {
  const { values } = parseArgs({ options: {
    'instance-dir': { type: 'string' },
    'credentials-file': { type: 'string' },
  } });
  if (!values['instance-dir'] || !values['credentials-file']) {
    throw new Error('用法：node scripts/catalog/configure-phone-admin.mjs --instance-dir <实例目录> --credentials-file <凭据 JSON>');
  }
  const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const instance = readJson(path.join(values['instance-dir'], 'catalog-instance.json'));
  const input = credentials.safeParse(readJson(values['credentials-file']));
  if (!input.success) throw new Error('凭据文件需要有效手机号和 8–128 位密码。profileId 为可选的既有管理员 ID。');
  const { phone, password, profileId, displayName } = input.data;
  const hash = await hashPassword(password);
  const owner = new pg.Client({
    host: instance.host, port: instance.port, database: instance.dbName,
    user: instance.bootstrapUser, password: instance.bootstrapPassword, connectionTimeoutMillis: 5_000,
  });
  await owner.connect();
  try {
    await owner.query('BEGIN');
    const { rows: [target] } = await owner.query(
      'SELECT current_database() AS db, inet_server_port() AS port, EXISTS (SELECT 1 FROM p0_02_meta.platform_instance WHERE run_id=$1) AS valid',
      [instance.runId],
    );
    if (!target.valid || target.db !== instance.dbName || target.port !== instance.port) {
      throw new Error('已连接的数据库与所选实例不一致。');
    }

    let authUserId;
    if (profileId) {
      const { rows: [admin] } = await owner.query(
        `SELECT m.auth_user_id FROM public.profiles p JOIN public.role r ON r.id=p.role_id
         JOIN p0_02_meta.ice_auth_user_map m ON m.ice_user_id=p.id
         JOIN p0_02_auth."user" u ON u.id=m.auth_user_id
         WHERE p.id=$1 AND p.is_active AND r.name='admin'`, [profileId],
      );
      if (!admin) throw new Error('找不到该已启用且关联认证凭据的管理员。');
      authUserId = admin.auth_user_id;
      await owner.query('UPDATE public.profiles SET phone=$1,updated_at=now() WHERE id=$2', [phone, profileId]);
      await owner.query('UPDATE p0_02_auth."user" SET phone=$1,"updatedAt"=now() WHERE id=$2', [phone, authUserId]);
    } else {
      authUserId = randomUUID();
      const adminId = randomUUID();
      const email = 'iceos-' + authUserId + '@phone.invalid';
      await owner.query(`INSERT INTO p0_02_auth."user"(id,email,name,phone,"emailVerified","createdAt","updatedAt")
        VALUES($1,$2,$3,$4,false,now(),now())`, [authUserId, email, displayName, phone]);
      await owner.query("INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES($1,$2,'{}')", [adminId, email]);
      await owner.query(`INSERT INTO public.profiles(id,display_name,phone,role_id,is_active)
        SELECT $1,$2,$3,id,true FROM public.role WHERE name='admin'`, [adminId, displayName, phone]);
      await owner.query('INSERT INTO p0_02_meta.ice_auth_user_map(auth_user_id,ice_user_id) VALUES($1,$2)', [authUserId, adminId]);
    }
    const updated = await owner.query(`UPDATE p0_02_auth.account SET password=$1,"updatedAt"=now()
      WHERE "userId"=$2 AND "providerId"='credential'`, [hash, authUserId]);
    if (!updated.rowCount) {
      await owner.query(`INSERT INTO p0_02_auth.account(id,"userId","accountId","providerId",password,"createdAt","updatedAt")
        VALUES($1,$2,$2,'credential',$3,now(),now())`, [randomUUID(), authUserId, hash]);
    }
    await owner.query('COMMIT');
    console.log('手机号管理员凭据已设置。');
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  } finally {
    await owner.end();
  }
}

configurePhoneAdmin().catch((error) => {
  if (error.code === '23505') console.error('手机号已绑定其他账号。');
  else if (error.code === '42703') console.error('请先安装数据库增量 069。');
  else if (error.code || error instanceof SyntaxError) console.error('管理员开通失败，请核对实例与凭据文件。');
  else console.error(error.message);
  process.exitCode = 1;
});
