'use client';

import { ChoiceField } from '@/components/ui/choice-field';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Tabs, type TabsTabValue } from '@base-ui/react/tabs';
import { KeyRound, Plus, Truck, UserRound, Warehouse, X } from 'lucide-react';

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { actionButtonClassName } from '@/ui/ice-v4/action-link';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';

import {
  createAccessAccountAction,
  getAccessAccountDetailAction,
  resetAccessPasswordAction,
  setAccessAccountActiveAction,
  updateAccessAccountAction,
} from '../server/actions';
import { isFeishuAccountEmail, marketLabel } from '../types';
import type {
  AccessAccountDetailDto,
  AccessAccountDto,
  AccessMarketOptionDto,
  AccessRoleDto,
  AccessWarehouseOptionDto,
} from '../types';
import styles from './access.module.css';
import accountStyles from './account-manager.module.css';

function groupWarehouses(options: AccessWarehouseOptionDto[]) {
  const groups = new Map<string, AccessWarehouseOptionDto[]>();
  for (const option of options) {
    const key = option.marketKey || '__unknown__';
    const list = groups.get(key) ?? [];
    list.push(option);
    groups.set(key, list);
  }
  return [...groups.entries()].sort(([left], [right]) => {
    if (left === '__unknown__') return 1;
    if (right === '__unknown__') return -1;
    return left.localeCompare(right);
  });
}

type DialogState =
  | { mode: 'create' }
  | { mode: 'edit'; account: AccessAccountDetailDto; initialTab: 'account' | 'scope' }
  | null;

const ROLE_CAPABILITIES = [
  ['canViewDomesticInventory', '国内库存'],
  ['canViewDomesticInventoryValue', '国内库存金额'],
  ['canViewInventory', '海外库存'],
  ['canViewAmount', '海外库存金额'],
  ['canSuggestInventoryMapping', '提交库存 SKU 对应建议'],
  ['canViewShipment', '物流在途'],
  ['canViewShipmentValue', '查看在途货值'],
  ['canViewCatalog', 'ICE 商品库'],
  ['canViewOperations', '操作记录'],
  ['canViewSync', '数据同步'],
  ['canViewProcurement', '采购下单'],
  ['canViewDomesticDispatch', '国内发货'],
] as const;

/**
 * 账号管理：搜索 / 角色与状态筛选 / 新增 / 编辑 / 启用停用 / 重置密码。
 * 角色决定功能与金额权限，账号决定具体市场与仓库范围（两者分开配置、不叠加多角色）。
 */
export function AccountManager({
  accounts,
  total,
  roles,
  warehouses,
  markets,
  filters,
  rolesHref,
}: {
  accounts: AccessAccountDto[];
  total: number;
  roles: AccessRoleDto[];
  warehouses: AccessWarehouseOptionDto[];
  markets: AccessMarketOptionDto[];
  filters: { q: string; role: string; status: string };
  rolesHref: string;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, startTransition] = useTransition();

  const groups = groupWarehouses(warehouses);
  const defaultRoleId = roles.find((role) => role.roleId === filters.role)?.roleId ?? roles[0]?.roleId ?? '';

  function refreshWithNotice(text: string) {
    invalidateWorkspaceReadViews('/dashboard/permissions', '/dashboard/operations', '/dashboard/integrations');
    setNotice({ tone: 'ok', text });
    router.refresh();
  }

  function toggleActive(account: AccessAccountDto) {
    if (account.isSystemAdmin || pending) return;
    setNotice(null);
    startTransition(async () => {
      const result = await setAccessAccountActiveAction({
        profileId: account.profileId,
        isActive: !account.isActive,
      });
      if (!result.success) {
        setNotice({ tone: 'error', text: result.error });
        return;
      }
      refreshWithNotice(account.isActive ? `已停用「${account.displayName}」。` : `已启用「${account.displayName}」。`);
    });
  }

  async function openEdit(profileId: string, initialTab: 'account' | 'scope') {
    setNotice(null);
    const result = await getAccessAccountDetailAction(profileId);
    if (!result.success) {
      setNotice({ tone: 'error', text: result.error });
      return;
    }
    setDialog({ mode: 'edit', account: result.data, initialTab });
  }

  return (
    <div data-ledger="" className={styles.page} data-testid="access-accounts">
      <section className={styles.panel}>
        <div className={`${styles.panelHead} ${accountStyles.listHead}`}>
          <div>
            <h2 className={accountStyles.listTitle}>账号列表</h2>
            <p className={accountStyles.caption}>为成员分配角色、海外仓库和物流市场。</p>
          </div>
          <div className={styles.actions}>
            <Link className={styles.secondaryButton} href={rolesHref}>角色管理</Link>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={() => { setNotice(null); setDialog({ mode: 'create' }); }}
              data-testid="account-create"
            >
              <Plus size={15} aria-hidden="true" /> 新增账号
            </button>
          </div>
        </div>

        <form className={styles.toolbar} method="get" action="/dashboard/permissions/accounts">
          <label className={styles.toolbarField}>
            <span className={styles.label}>搜索姓名或手机号</span>
            <input
              className={styles.input}
              name="q"
              defaultValue={filters.q}
              placeholder="姓名 / 手机号"
              data-testid="account-search"
            />
          </label>
          <label className={styles.toolbarField}>
            <span className={styles.label}>角色</span>
            <ChoiceField className={styles.select} name="role" defaultValue={filters.role} data-testid="account-role-filter">
              <option value="">全部角色</option>
              {roles.map((role) => (
                <option key={role.roleId} value={role.roleId}>{role.name}</option>
              ))}
            </ChoiceField>
          </label>
          <label className={styles.toolbarField}>
            <span className={styles.label}>状态</span>
            <ChoiceField className={styles.select} name="status" defaultValue={filters.status} data-testid="account-status-filter">
              <option value="">全部状态</option>
              <option value="active">启用</option>
              <option value="inactive">停用</option>
            </ChoiceField>
          </label>
          <button type="submit" className={styles.secondaryButton}>查询</button>
          <Link className={styles.secondaryButton} href="/dashboard/permissions/accounts">清空</Link>
          <span className={styles.toolbarSpacer} />
          <span className={styles.muted} data-testid="account-total">共 {total} 个账号</span>
        </form>

        {notice ? (
          <p
            className={`${styles.notice} ${notice.tone === 'ok' ? styles.noticeOk : styles.noticeError}`}
            role="status"
            data-testid="account-notice"
          >
            {notice.text}
          </p>
        ) : null}

        <div className={styles.tableWrap} data-workspace-scroll>
          <table className={`${styles.table} ${accountStyles.table}`}>
            <thead>
              <tr>
                <th scope="col">姓名 / 手机号</th>
                <th scope="col">角色</th>
                <th scope="col">海外库存金额</th>
                <th scope="col">海外仓库</th>
                <th scope="col">物流市场</th>
                <th scope="col">状态</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {accounts.length === 0 ? (
                <tr>
                  <td colSpan={7} className={accountStyles.emptyRow}>没有符合条件的账号。</td>
                </tr>
              ) : null}
              {accounts.map((account) => (
                <tr key={account.profileId} data-testid="account-row" data-account-name={account.displayName}>
                  <th scope="row">
                    <strong className={accountStyles.displayName}>{account.displayName}</strong>
                    <span className={accountStyles.accountEmail}>
                      {account.phone ?? (isFeishuAccountEmail(account.email) ? '飞书账号' : account.email ?? '未绑定')}
                    </span>
                  </th>
                  <td data-label="角色">{account.roleName ?? (account.isSystemAdmin ? '管理员' : '—')}</td>
                  <td data-label="海外库存金额">{account.canViewAmount ? '允许' : '关闭'}</td>
                  <td data-label="海外仓库">
                    {account.isSystemAdmin
                      ? '全站'
                      : account.warehouseCount === 0
                        ? '未分配'
                        : `${account.markets.map((market) => marketLabel(market)).join('、')} · ${account.warehouseCount} 个仓`}
                  </td>
                  <td data-label="物流市场" data-testid="account-logistics-markets">
                    {account.isSystemAdmin
                      ? '全部市场'
                      : account.logisticsMarkets.length === 0
                        ? '未授权'
                        : `${account.logisticsMarkets.map((market) => marketLabel(market)).join('、')}物流`}
                  </td>
                  <td data-label="状态">
                    <span
                      className={`${styles.badge} ${account.isActive ? styles.badgeOn : styles.badgeOff}`}
                      data-testid="account-status"
                    >
                      {account.isActive ? '启用' : '停用'}
                    </span>
                  </td>
                  <td data-label="操作">
                    <div className={`${styles.rowActions} ${accountStyles.rowActions}`}>
                      <button
                        type="button"
                        className={styles.linkButton}
                        onClick={() => { void openEdit(account.profileId, 'account'); }}
                        data-testid="account-edit"
                      >
                        编辑
                      </button>
                      {!account.isSystemAdmin && !account.domesticWarehouseCode ? (
                        <button
                          type="button"
                          className={styles.linkButton}
                          onClick={() => { void openEdit(account.profileId, 'scope'); }}
                          data-testid="account-edit-scope"
                        >
                          数据范围
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={styles.linkButton}
                        onClick={() => toggleActive(account)}
                        disabled={account.isSystemAdmin || pending}
                        data-testid="account-toggle"
                      >
                        {account.isActive ? '停用' : '启用'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {dialog ? (
        <AccountDialog
          key={dialog.mode === 'edit' ? dialog.account.profileId : 'create'}
          dialog={dialog}
          roles={roles}
          groups={groups}
          markets={markets}
          defaultRoleId={defaultRoleId}
          onClose={() => setDialog(null)}
          onSaved={(text) => { setDialog(null); refreshWithNotice(text); }}
        />
      ) : null}
    </div>
  );
}

function AccountDialog({
  dialog,
  roles,
  groups,
  markets,
  defaultRoleId,
  onClose,
  onSaved,
}: {
  dialog: Exclude<DialogState, null>;
  roles: AccessRoleDto[];
  groups: Array<[string, AccessWarehouseOptionDto[]]>;
  markets: AccessMarketOptionDto[];
  defaultRoleId: string;
  onClose: () => void;
  onSaved: (text: string) => void;
}) {
  const editing = dialog.mode === 'edit' ? dialog.account : null;
  const canResetPassword = editing && (editing.phone || (!editing.isSystemAdmin && !isFeishuAccountEmail(editing.email)));
  const [displayName, setDisplayName] = useState(editing?.displayName ?? '');
  const [phone, setPhone] = useState(editing?.phone ?? '');
  const [password, setPassword] = useState('');
  const [roleId, setRoleId] = useState(editing?.isSystemAdmin ? 'admin' : editing ? (editing.roleId ?? '') : defaultRoleId);
  const [isActive, setIsActive] = useState(editing?.isActive ?? true);
  const [selected, setSelected] = useState<string[]>(editing?.warehouses.map((row) => row.warehouseId) ?? []);
  const [selectedMarkets, setSelectedMarkets] = useState<string[]>(editing?.logisticsMarkets ?? []);
  const [resetPassword, setResetPassword] = useState('');
  const [activeTab, setActiveTab] = useState<TabsTabValue>(dialog.mode === 'edit' ? dialog.initialTab : 'account');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const selectedRole = roles.find((role) => role.roleId === roleId);
  const warehouseOnly = selectedRole?.presetKey === 'domestic_warehouse';
  const canEditScope = roleId !== 'admin' && !warehouseOnly;
  const visibleTab = activeTab === 'scope' && !canEditScope ? 'account' : activeTab;

  function toggleWarehouse(warehouseId: string) {
    setSelected((current) => (current.includes(warehouseId)
      ? current.filter((entry) => entry !== warehouseId)
      : [...current, warehouseId]));
  }

  function toggleMarket(list: AccessWarehouseOptionDto[], allSelected: boolean) {
    const ids = list.map((option) => option.warehouseId);
    setSelected((current) => (allSelected
      ? current.filter((entry) => !ids.includes(entry))
      : [...new Set([...current, ...ids])]));
  }

  function toggleLogisticsMarket(market: string) {
    setSelectedMarkets((current) => (current.includes(market)
      ? current.filter((entry) => entry !== market)
      : [...current, market].sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'))));
  }

  function save() {
    setNotice(null);
    startTransition(async () => {
      const result = editing
        ? await updateAccessAccountAction({
          profileId: editing.profileId,
          displayName,
          phone,
          roleId,
          isActive,
          warehouseIds: selected,
          marketKeys: selectedMarkets,
        })
        : await createAccessAccountAction({
          displayName,
          phone,
          password,
          roleId,
          warehouseIds: selected,
          marketKeys: selectedMarkets,
          isActive,
        });
      if (!result.success) {
        setNotice({ tone: 'error', text: result.error });
        return;
      }
      onSaved(editing ? `已保存「${displayName}」的账号设置。` : `已创建账号「${displayName}」。`);
    });
  }

  function resetPasswordNow() {
    if (!editing) return;
    setNotice(null);
    startTransition(async () => {
      const result = await resetAccessPasswordAction({ profileId: editing.profileId, password: resetPassword });
      if (!result.success) {
        setNotice({ tone: 'error', text: result.error });
        return;
      }
      setResetPassword('');
      setNotice({ tone: 'ok', text: '已重置密码，请把新密码线下告知本人。' });
    });
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent data-ice-write="" className={accountStyles.dialog} showCloseButton={false} data-testid="account-dialog">
        <header className={accountStyles.dialogHeader}>
          <div>
            <DialogTitle className={accountStyles.dialogTitle}>
              {editing ? `编辑账号 · ${editing.displayName}` : '新增账号'}
            </DialogTitle>
            <DialogDescription className={accountStyles.caption}>
              {editing?.phone ?? '配置手机号与角色。'}
            </DialogDescription>
          </div>
          <button type="button" className={accountStyles.close} onClick={onClose} disabled={pending} aria-label="关闭">
            <X size={19} aria-hidden="true" />
          </button>
        </header>
        <Tabs.Root value={visibleTab} onValueChange={setActiveTab} className={accountStyles.tabs}>
          <Tabs.List className={accountStyles.tabList} data-segments="" aria-label="账号设置">
            <Tabs.Tab className={accountStyles.tab} value="account" data-testid="account-tab-details">
              <UserRound size={15} aria-hidden="true" /> 账号与角色
            </Tabs.Tab>
            {canEditScope && (
              <Tabs.Tab className={accountStyles.tab} value="scope" data-testid="account-tab-scope">
                <Warehouse size={15} aria-hidden="true" /> 数据范围
              </Tabs.Tab>
            )}
            {canResetPassword ? (
              <Tabs.Tab className={accountStyles.tab} value="password" data-testid="account-tab-password">
                <KeyRound size={15} aria-hidden="true" /> 密码
              </Tabs.Tab>
            ) : null}
          </Tabs.List>
          {notice ? (
            <p
              className={`${accountStyles.dialogNotice} ${styles.notice} ${notice.tone === 'ok' ? styles.noticeOk : styles.noticeError}`}
              role={notice.tone === 'error' ? 'alert' : 'status'}
            >
              {notice.text}
            </p>
          ) : null}
          <Tabs.Panel value="account" className={accountStyles.tabPanel}>
            <div className={styles.twoCols}>
              <label className={styles.field}>
                <span className={styles.label + " required-label"}>姓名</span>
                <input
                  className={styles.input}
                  value={displayName}
                  maxLength={60}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder="例如：王小明"
                  data-testid="account-name"
                />
              </label>
              <label className={styles.field}>
                <span className={styles.label + (!editing ? " required-label" : "")}>手机号</span>
                <input
                  className={styles.input}
                  type="tel"
                  value={phone}
                  maxLength={11}
                  autoComplete="off"
                  onChange={(event) => setPhone(event.target.value)}
                  data-testid="account-phone"
                />
              </label>
              {!editing ? (
                <label className={styles.field}>
                  <span className={styles.label + " required-label"}>初始密码（至少 8 位）</span>
                  <input
                    className={styles.input}
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete="new-password"
                    data-testid="account-password"
                  />
                </label>
              ) : null}
              <label className={styles.field}>
                <span className={styles.label + (!editing?.isSystemAdmin ? " required-label" : "")}>角色</span>
                <ChoiceField
                  className={styles.select}
                  value={roleId}
                  disabled={editing?.isSystemAdmin}
                  onValueChange={(choice) => setRoleId(choice)}
                  data-testid="account-role"
                >
                  <option value="" disabled>请选择角色</option>
                  <option value="admin">管理员 / 运营</option>
                  {roles.map((role) => <option key={role.roleId} value={role.roleId}>{role.name}</option>)}
                </ChoiceField>
              </label>
            </div>
            {warehouseOnly && <p className={accountStyles.caption}>国内仓库 · 广州昕兰仓</p>}
            {selectedRole ? (
              <section className={accountStyles.roleSummary} aria-label={`${selectedRole.name}的角色权限`}>
                <h3 className={accountStyles.sectionTitle}>角色权限</h3>
                <dl className={accountStyles.capabilities}>
                  {ROLE_CAPABILITIES.map(([key, label]) => (
                    <div key={key}>
                      <dt>{label}</dt>
                      <dd className={selectedRole[key] ? accountStyles.capabilityOn : accountStyles.caption}>
                        {selectedRole[key] ? '开启' : '关闭'}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ) : null}
            <label className={`${styles.checkRow} ${accountStyles.activeSetting}`}>
              <input
                type="checkbox"
                checked={isActive}
                disabled={editing?.isSystemAdmin}
                onChange={(event) => setIsActive(event.target.checked)}
                data-testid="account-active"
              />
              <span>
                账号启用
                <span className={styles.checkHint}>停用后账号无法使用系统，历史操作记录仍归属该账号。</span>
              </span>
            </label>
          </Tabs.Panel>

          <Tabs.Panel value="scope" className={accountStyles.tabPanel}>
            <section className={accountStyles.scopeSection}>
              <h3 className={accountStyles.sectionTitle}><Warehouse size={16} aria-hidden="true" /> 国内库存</h3>
              <p className={accountStyles.caption}>
                {selectedRole?.canViewDomesticInventory
                  ? '所选角色可查看整份聚水潭库存快照。'
                  : '国内库存由所选角色的「国内库存」权限控制。'}
              </p>
            </section>
            <section className={accountStyles.scopeSection}>
              <div className={accountStyles.sectionHeader}>
                <div>
                  <h3 className={accountStyles.sectionTitle}><Warehouse size={16} aria-hidden="true" /> 海外仓库</h3>
                  <p className={accountStyles.caption}>
                    {selectedRole?.canViewInventory
                      ? '选择成员可以查看库存的仓库。'
                      : '仓库授权在角色开启海外库存后生效。'}
                  </p>
                </div>
                <span className={accountStyles.selectionCount}>已选 {selected.length} 个仓</span>
              </div>
              <div className={accountStyles.scopeGrid} data-testid="account-scope">
                {groups.length === 0 ? <p className={accountStyles.caption}>暂无可授权的海外仓库。</p> : null}
                {groups.map(([marketKey, list]) => {
                  const selectedCount = list.filter((option) => selected.includes(option.warehouseId)).length;
                  const allSelected = selectedCount === list.length;
                  return (
                    <div key={marketKey} className={accountStyles.marketBlock}>
                      <div className={accountStyles.marketHead}>
                        <h4>{marketLabel(marketKey)} <span className={accountStyles.caption}>{selectedCount}/{list.length}</span></h4>
                        <button type="button" onClick={() => toggleMarket(list, allSelected)} className={actionButtonClassName}>
                          {allSelected ? '取消本市场' : '全选本市场'}
                        </button>
                      </div>
                      {list.map((option) => (
                        <label key={option.warehouseId} className={accountStyles.choice}>
                          <input
                            type="checkbox"
                            checked={selected.includes(option.warehouseId)}
                            onChange={() => toggleWarehouse(option.warehouseId)}
                            data-testid="account-warehouse"
                            data-warehouse-name={option.name}
                          />
                          <span>{option.name}</span>
                          <small className={accountStyles.warehouseId}>{option.externalId}</small>
                        </label>
                      ))}
                    </div>
                  );
                })}
              </div>
            </section>

            <section className={accountStyles.scopeSection}>
              <div className={accountStyles.sectionHeader}>
                <div>
                  <h3 className={accountStyles.sectionTitle}><Truck size={16} aria-hidden="true" /> 物流市场</h3>
                  <p className={accountStyles.caption} data-testid="account-logistics-hint">
                    {selectedRole?.canViewShipment
                      ? '单独选择成员可以查看在途货票的市场。'
                      : '市场授权在角色开启物流在途后生效。'}
                  </p>
                </div>
                <span className={accountStyles.selectionCount}>已选 {selectedMarkets.length} 个市场</span>
              </div>
              <div className={accountStyles.logisticsChoices} data-testid="account-logistics-scope">
                {markets.length === 0 ? (
                  <span className={accountStyles.caption}>暂无可授权的物流市场。</span>
                ) : markets.map((option) => (
                  <label key={option.market} className={accountStyles.choice}>
                    <input
                      type="checkbox"
                      checked={selectedMarkets.includes(option.market)}
                      onChange={() => toggleLogisticsMarket(option.market)}
                      data-testid="account-logistics-market"
                      data-market={option.market}
                    />
                    <span>{marketLabel(option.market)}物流</span>
                  </label>
                ))}
              </div>
            </section>
          </Tabs.Panel>

          {canResetPassword ? (
            <Tabs.Panel value="password" className={accountStyles.tabPanel}>
              <section className={accountStyles.scopeSection}>
                <h3 className={accountStyles.sectionTitle}><KeyRound size={16} aria-hidden="true" /> 重置密码</h3>
                <label className={`${styles.field} ${accountStyles.passwordField}`}>
                  <span className={styles.label + " required-label"}>新密码（至少 8 位）</span>
                  <input
                    className={styles.input}
                    type="password"
                    value={resetPassword}
                    onChange={(event) => setResetPassword(event.target.value)}
                    autoComplete="new-password"
                    data-testid="account-reset-password"
                  />
                </label>
                <p className={accountStyles.caption}>点击「重置密码」后立即生效。</p>
              </section>
            </Tabs.Panel>
          ) : null}
        </Tabs.Root>
        <footer className={`${styles.dialogFoot} ${accountStyles.dialogFooter}`}>
          <button type="button" className={styles.secondaryButton} onClick={onClose} disabled={pending}>取消</button>
          {visibleTab === 'password' ? (
            <button
              type="button"
              className={styles.primaryButton}
              onClick={resetPasswordNow}
              disabled={pending || resetPassword.length < 8}
              data-testid="account-reset-submit"
            >
              {pending ? '重置中…' : '重置密码'}
            </button>
          ) : (
            <button type="button" className={styles.primaryButton} onClick={save} disabled={pending} data-testid="account-save">
              {pending ? '保存中…' : editing ? '保存设置' : '创建账号'}
            </button>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
