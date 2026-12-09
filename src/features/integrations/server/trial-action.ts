'use server';

import { z } from 'zod';
import { requireActiveAdmin } from '@/lib/auth';
import { getConfiguredCrmInventoryAccess } from '../crm/auth';
import { inventoryQueryIceCode, inventoryQueryPage } from '../crm/product-inventory-input';
import { recordIntegrationCall } from './call-records';
import { runLoggedInventoryQuery, type IntegrationInventoryResult } from './inventory-query';

export type IntegrationTrialState = {
  recordId?: string;
  status?: number;
  error?: string;
  result?: IntegrationInventoryResult;
};

const trialSchema = z.object({
  iceCode: inventoryQueryIceCode,
  page: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(inventoryQueryPage),
});

export async function runIntegrationTrial(
  _previous: IntegrationTrialState,
  form: FormData,
): Promise<IntegrationTrialState> {
  const admin = await requireActiveAdmin().catch(() => null);
  if (!admin) return { status: 403, error: '当前账号无权试查接口。' };
  const actor = { profileUserId: admin.id };
  const protocol = form.get('protocol');
  if (protocol !== 'rest' && protocol !== 'mcp') return { status: 400, error: '请选择受支持的接口。' };

  const iceCode = form.get('iceCode');
  const parsed = trialSchema.safeParse({
    iceCode: iceCode === null || (typeof iceCode === 'string' && !iceCode.trim()) ? undefined : iceCode,
    page: form.get('page'),
  });
  const started = performance.now();
  try {
    const member = parsed.success ? await getConfiguredCrmInventoryAccess() : null;
    if (!parsed.success || !member?.ok) {
      const status = member?.status ?? 400;
      const errors = {
        400: ['invalid_query', '请输入有效的货号和正整数页码。'],
        403: ['forbidden', '接入成员当前没有查询权限。请核对成员状态和授权范围。'],
        503: ['service_unavailable', '接入未配置。请先在当前实例配置服务令牌和接入成员。'],
      } as const;
      const [errorCode, error] = errors[status];
      const recordId = await recordIntegrationCall(actor, {
        protocol, source: 'management',
        iceCode: parsed.success ? parsed.data.iceCode ?? null : null,
        page: parsed.success ? parsed.data.page : null,
        status, errorCode, durationMs: Math.round(performance.now() - started),
      });
      return { status, error, recordId };
    }

    const outcome = await runLoggedInventoryQuery(member, actor, {
      protocol, source: 'management',
      iceCode: parsed.data.iceCode ?? null,
      page: parsed.data.page,
    });
    if (outcome.status === 200) return outcome;
    return {
      status: outcome.status,
      recordId: outcome.recordId,
      error: outcome.status === 403 ? '接入成员当前没有查询权限。' : '暂时无法读取商品库存，请稍后再试。',
    };
  } catch {
    console.error('Integration management query failed');
    return { status: 503, error: '试查未完成，请检查本地数据库和接口调用记录配置。' };
  }
}
