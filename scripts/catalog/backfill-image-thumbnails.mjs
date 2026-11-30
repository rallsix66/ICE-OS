import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { FIXTURE_IDS, REPO_ROOT, readArgs } from './prepare.mjs';
import { createTsLoader } from './feishu-source/ts-loader.mjs';
import { listThumbnailJobs, prepareCatalogThumbnails } from '../../src/features/catalog/price-source/thumbnail-preparation.mjs';

// --dry-run（默认）只计数。--cached-only 只处理已经保存的原图。
const flags = process.argv.slice(2);
const { runId, instanceRoot } = readArgs(flags);
const commit = flags.includes('--commit');
const cachedOnly = flags.includes('--cached-only');
if (commit && flags.includes('--dry-run')) throw new Error('Choose either --dry-run or --commit.');
const instance = JSON.parse(await fs.readFile(path.join(instanceRoot, 'catalog-instance.json'), 'utf8'));
if (commit && instance.dbName === 'iceos_catalog_run_20261026T211500Z_11a22b33' && !flags.includes('--allow-live-commit')) {
  throw new Error('LIVE_COMMIT_REQUIRES_ALLOW_LIVE_COMMIT');
}

const client = new pg.Client({
  user: instance.bootstrapUser, password: instance.bootstrapPassword,
  host: instance.host, port: instance.port, database: instance.dbName,
});
let tempDir;
await client.connect();
try {
  await client.query('SET ROLE ice_p0_02_app_runner');
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [FIXTURE_IDS.admin]);
  const jobs = await listThumbnailJobs(client, null, cachedOnly);
  if (!commit || !jobs.length) {
    console.log(JSON.stringify({ runId, dryRun: !commit, cachedOnly, pending: jobs.length }));
  } else {
    let download = async () => { throw new Error('Cached-only backfill does not download.'); };
    if (!cachedOnly) {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iceos-thumbnail-backfill-'));
      const loader = createTsLoader({ tempDir });
      const reader = await loader.load(path.join(REPO_ROOT, 'src/features/catalog/price-source/feishu-price-reader.ts'));
      download = reader.downloadPriceImage;
    }
    const counts = await prepareCatalogThumbnails(jobs, {
      readClient: (read) => read(client), writeClient: (write) => write(client), cachedOnly, download,
    });
    console.log(JSON.stringify({ runId, dryRun: false, cachedOnly, ...counts }));
    if (counts.failed) process.exitCode = 1;
  }
} finally {
  await client.end();
  if (tempDir && path.dirname(tempDir) === path.resolve(os.tmpdir())) {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
