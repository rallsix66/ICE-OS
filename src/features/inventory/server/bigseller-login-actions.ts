'use server';

import { isBigSellerLoginEnabled, startBigSellerLogin } from './bigseller-login';
import { getInventorySyncOverview, requireInventoryAdmin } from './reads';

export async function startBigSellerLoginAction() {
  try {
    const identity = await requireInventoryAdmin();
    if (!isBigSellerLoginEnabled()) {
      return { ok: false as const, message: '这台服务器尚未开放 BigSeller 网页登录。' };
    }
    const overview = await getInventorySyncOverview(identity);
    const label = overview.account.label?.trim();
    if (!label || overview.account.status === 'disabled') {
      return { ok: false as const, message: '请先确认要登录的 BigSeller 账号已在 ICEOS 绑定并启用。' };
    }
    return startBigSellerLogin(identity.profileUserId, label);
  } catch {
    return { ok: false as const, message: '无法打开 BigSeller 登录窗口，请确认管理员权限和服务器配置。' };
  }
}
