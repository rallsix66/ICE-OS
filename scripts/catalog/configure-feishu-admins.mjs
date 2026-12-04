import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';

const usage = '用法：node scripts/catalog/configure-feishu-admins.mjs --instance-dir <实例目录> --open-ids-file <名单 JSON 文件>';

async function configureFeishuAdmins() {
  const { values } = parseArgs({ options: {
    'instance-dir': { type: 'string' },
    'open-ids-file': { type: 'string' },
  } });
  const instanceDir = values['instance-dir'];
  const filename = values['open-ids-file'];
  if (!instanceDir || !filename) throw new Error(usage);

  let openIds;
  try {
    openIds = JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('无法读取飞书名单文件，请使用 JSON 字符串数组。');
  }
  if (!Array.isArray(openIds) || openIds.some((id) => typeof id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(id.trim()))) {
    throw new Error('名单必须是由 ICEOS 飞书应用取得的 open_id 数组，空数组表示清空待生效名单。');
  }

  const instance = JSON.parse(readFileSync(path.join(instanceDir, 'catalog-instance.json'), 'utf8'));
  const env = JSON.parse(readFileSync(path.join(instanceDir, 'env.catalog.json'), 'utf8'));
  const authTarget = new URL(env.P0_02_AUTH_DATABASE_URL);
  if (!instance.runId || env.P0_02_RUN_ID !== instance.runId
    || authTarget.hostname !== instance.host || Number(authTarget.port) !== instance.port
    || decodeURIComponent(authTarget.pathname.slice(1)) !== instance.dbName) {
    throw new Error('实例标识与飞书登录数据库配置不一致。');
  }
  const appId = env.P0_02_FEISHU_APP_ID?.trim();
  const tenantKey = env.P0_02_FEISHU_TENANT_KEY?.trim();
  if (!appId || !tenantKey || !env.P0_02_FEISHU_APP_SECRET?.trim()) {
    throw new Error('目标实例尚未配置飞书登录。');
  }
  // 与 p0-02-feishu-oauth.ts 写入 Better Auth accountId 的身份算法一致。
  const accountIds = [...new Set(openIds.map((id) => createHash('sha256')
    .update(JSON.stringify([appId, tenantKey, id.trim()]))
    .digest('hex')))];

  const owner = new pg.Client({
    host: instance.host,
    port: instance.port,
    database: instance.dbName,
    user: instance.bootstrapUser,
    password: instance.bootstrapPassword,
    connectionTimeoutMillis: 5_000,
  });
  await owner.connect();
  try {
    await owner.query('BEGIN');
    const { rows: [target] } = await owner.query(`SELECT current_database() AS database,
      inet_server_port() AS port,
      EXISTS (SELECT 1 FROM p0_02_meta.platform_instance WHERE run_id = $1) AS matches_run`, [instance.runId]);
    if (target.database !== instance.dbName || target.port !== instance.port || !target.matches_run) {
      throw new Error('已连接的数据库与目标实例不一致。');
    }
    await owner.query(`DELETE FROM p0_02_meta.feishu_admin_preauthorization
      WHERE granted_profile_id IS NULL AND NOT (account_id = ANY($1::text[]))`, [accountIds]);
    await owner.query(`INSERT INTO p0_02_meta.feishu_admin_preauthorization (account_id)
      SELECT input.account_id FROM unnest($1::text[]) AS input(account_id)
      WHERE NOT EXISTS (
        SELECT 1 FROM p0_02_auth.account a
        WHERE a."providerId" = 'feishu' AND a."accountId" = input.account_id
      )
      ON CONFLICT (account_id) DO NOTHING`, [accountIds]);
    const { rows: [counts] } = await owner.query(`SELECT
      count(*) FILTER (WHERE p.account_id IS NOT NULL AND p.granted_profile_id IS NULL)::int AS pending,
      count(*) FILTER (WHERE p.granted_profile_id IS NOT NULL)::int AS granted,
      count(*) FILTER (WHERE p.account_id IS NULL)::int AS previously_registered
      FROM unnest($1::text[]) AS input(account_id)
      LEFT JOIN p0_02_meta.feishu_admin_preauthorization p USING (account_id)`, [accountIds]);
    await owner.query('COMMIT');
    console.log(`飞书管理员预授权已保存。待首次登录 ${counts.pending} 人，已通过名单开通 ${counts.granted} 人，已有账号需单独处理 ${counts.previously_registered} 人。`);
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  } finally {
    await owner.end();
  }
}

configureFeishuAdmins().catch((error) => {
  if (error.code === '42P01') {
    console.error('目标实例尚未安装飞书管理员预授权迁移 062。');
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
