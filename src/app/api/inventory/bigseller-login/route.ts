import { z } from 'zod';
import {
  BIGSELLER_LOGIN_HEIGHT, BIGSELLER_LOGIN_WIDTH, type BigSellerLoginReply,
} from '@/features/inventory/bigseller-login-contract';
import { isBigSellerLoginEnabled, updateBigSellerLogin } from '@/features/inventory/server/bigseller-login';
import { requireInventoryAdmin } from '@/features/inventory/server/reads';

export const runtime = 'nodejs';

const input = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pointer'),
    action: z.enum(['down', 'move', 'up']),
    x: z.number().min(0).max(BIGSELLER_LOGIN_WIDTH - 1),
    y: z.number().min(0).max(BIGSELLER_LOGIN_HEIGHT - 1),
  }),
  z.object({
    kind: z.literal('key'),
    key: z.string().regex(/^(?:Tab|Shift\+Tab|Enter|Backspace|Delete|Arrow(?:Left|Right|Up|Down)|Home|End|Escape|Control\+a|Meta\+a)$/),
  }),
  z.object({ kind: z.literal('text'), text: z.string().min(1).max(1_024) }),
  z.object({ kind: z.literal('scroll'), deltaY: z.number().min(-2_000).max(2_000) }),
]);
const requestSchema = z.object({
  sessionId: z.uuid(),
  command: z.union([
    z.object({ type: z.enum(['frame', 'finish', 'close']) }),
    z.object({ type: z.literal('input'), event: input }),
  ]),
});

function json(reply: BigSellerLoginReply, status = 200) {
  return Response.json(reply, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin') {
    return json({ state: 'error', message: '登录窗口请求来源无效。' }, 403);
  }
  // Only accept JSON from the same-origin client, with no cross-origin CORS.
  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return json({ state: 'error', message: '登录窗口请求格式无效。' }, 415);
  }
  const identity = await requireInventoryAdmin().catch(() => null);
  if (!identity) {
    return json({ state: 'error', message: '请使用管理员账号登录 ICEOS。' }, 403);
  }
  if (!isBigSellerLoginEnabled()) {
    return json({ state: 'error', message: '这台服务器尚未开放 BigSeller 网页登录。' }, 404);
  }
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ state: 'error', message: '登录窗口请求无效，请关闭后重试。' }, 400);
  }
  const { sessionId, command } = parsed.data;
  // Keystrokes stay in the body. Next's development logger prints Server Action arguments.
  try {
    return json(await updateBigSellerLogin(identity.profileUserId, sessionId, command));
  } catch {
    return json({ state: 'error', message: '无法继续本次登录，请重新打开窗口。' }, 500);
  }
}
