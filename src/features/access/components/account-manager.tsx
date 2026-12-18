'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { useState, useTransition } from 'react';
import { ChoiceField } from '@/components/ui/choice-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { permissionGroups } from '../permissions-catalog';
import { createAccessAccountV3Action, deleteAccessAccountAction, resetAccessPasswordAction, updateAccessAccountV3Action } from '../server/actions';
import type { AccessAccountDto, AccessRoleDto, AccessRoleScope, AccessWarehouseOptionDto } from '../types';
import type { DomesticWarehouseOption } from './role-manager';
import styles from './account-manager.module.css';
import { ChevronDown } from 'lucide-react';
import { SearchField } from '@/ui/ice-v4/data-surface';
import { DetailTabs } from '@/ui/ice-v4/detail-tabs';
import surface from '@/ui/ice-v4/data-surface.module.css';

function scopeSummary(role: AccessRoleScope | null | undefined, warehouses: AccessWarehouseOptionDto[], domestic: DomesticWarehouseOption[]) {
  if (!role) return [];
  const { permissions } = role;
  return [
    permissions.includes('inventory.overseas.view') && (role.overseasScope === 'all' ? '全部海外仓' : role.warehouseIds.map((id) => warehouses.find((w) => w.warehouseId === id)?.name ?? '未提供').join('、') || '未绑海外仓'),
    permissions.includes('shipment.view') && (role.logisticsScope === 'all' ? '全部物流市场' : role.logisticsMarkets.join('、') || '未绑物流市场'),
    (permissions.includes('procurement.view') || (role.roleType === 'factory' && permissions.includes('catalog.view'))) &&
      (role.procurementScope === 'factory' ? role.factories.join('、') || '未绑工厂' : role.procurementScope === 'all' ? '全部采购单' : '仅指派给本人'),
    permissions.includes('dispatch.view') && (role.dispatchScope === 'all' ? '全部国内发货单' : role.domesticWarehouses.map((code) => domestic.find((w) => w.code === code)?.name ?? '未提供').join('、') || '未绑国内仓'),
  ].filter(Boolean);
}

export function AccountManager({ accounts, total, pageNumber = 1, pageSize = 100, roles, warehouses, domesticWarehouses, filters, currentProfileId = null }: {
  accounts: AccessAccountDto[]; total: number; pageNumber?: number; pageSize?: number; roles: AccessRoleDto[]; warehouses: AccessWarehouseOptionDto[];
  domesticWarehouses: DomesticWarehouseOption[]; filters: { q: string; role: string }; currentProfileId?: string | null;
}) {
  const router = useRouter();
  const [query, setQuery] = useState(filters.q);
  const [roleFilter, setRoleFilter] = useState(filters.role);
  function applyFilters(q: string, role: string) {
    router.push(`/dashboard/permissions/accounts?${new URLSearchParams({ q, role })}`);
  }
  const [editor, setEditor] = useState<{ account: AccessAccountDto | null; tab: 'account' | 'password' } | null>(null);
  const [target, setTarget] = useState<AccessAccountDto | null>(null);
  const [notice, setNotice] = useState('');
  const [pending, start] = useTransition();
  const pageHref = (page: number) => ({ pathname: '/dashboard/permissions/accounts', query: { ...filters, page } });
  return <div className={styles.panel}>
    <form className={styles.toolbar} action="/dashboard/permissions/accounts">
      <SearchField name="q" ariaLabel="搜索账号" value={query} onChange={setQuery} onClear={() => applyFilters('', roleFilter)} placeholder="姓名或手机号" submit />
      <ChoiceField align="start" name="role" aria-label="按角色筛选" value={roleFilter} onValueChange={(role) => { setRoleFilter(role); applyFilters(query, role); }}><option value="">全部角色</option>{roles.map((role) => <option key={role.roleId} value={role.roleId}>{role.name}</option>)}</ChoiceField>
      <Button type="button" onClick={() => setEditor({ account: null, tab: 'account' })}>新增账号</Button>
    </form>
    {notice && <p role="status">{notice}</p>}
    <div className={styles.tableWrap}><table>
      <thead><tr><th>姓名</th><th>手机号</th><th>角色</th><th>数据范围</th><th>操作</th></tr></thead>
      <tbody>{accounts.map((account) => <tr key={account.profileId}>
        <td data-label="姓名">{account.displayName}</td><td data-label="手机号">{account.phone ?? '未提供'}</td>
        <td data-label="角色">{account.isSystemAdmin ? '系统管理员' : account.roleName ?? '未分配'}</td>
        <td data-label="数据范围">{account.isSystemAdmin ? '全部数据' : scopeSummary(account.roleSummary, warehouses, domesticWarehouses).join(' · ') ||
          domesticWarehouses.find((w) => w.code === account.domesticWarehouseCode)?.name || '—'}</td>
        <td data-label="操作"><div className={styles.rowActions}>
          <Button variant="ghost" size="sm" onClick={() => setEditor({ account, tab: 'account' })}>编辑</Button>
          <Button variant="ghost" size="sm" onClick={() => setEditor({ account, tab: 'password' })}>重置密码</Button>
          {account.profileId !== currentProfileId && <Button variant="ghost" size="sm" onClick={() => setTarget(account)}>删除</Button>}
        </div></td>
      </tr>)}</tbody>
    </table></div>
    <div className={styles.rowActions}>
      <p className={styles.muted}>{total === 0 ? '无记录' : `共 ${total} 个账号`}</p>
      {pageNumber > 1 && <Link href={pageHref(pageNumber - 1)}>上一页</Link>}
      {pageNumber * pageSize < total && <Link href={pageHref(pageNumber + 1)}>下一页</Link>}
    </div>
    {editor && <AccountEditor account={editor.account} initialTab={editor.tab} roles={roles} warehouses={warehouses} domesticWarehouses={domesticWarehouses}
      close={() => setEditor(null)} complete={(message) => { invalidateWorkspaceReadViews('/dashboard/permissions', '/dashboard/operations'); setNotice(message); setEditor(null); }} />}
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open && !pending) setTarget(null); }}>
      <DialogContent><DialogTitle>删除账号</DialogTitle><DialogDescription>删除「{target?.displayName}」后，该账号会退出登录，手机号可重新开户。</DialogDescription>
        <div className={styles.rowActions}><Button variant="outline" disabled={pending} onClick={() => setTarget(null)}>取消</Button>
          <Button variant="destructive" disabled={pending} onClick={() => {
            if (!target) return;
            start(async () => {
              const result = await deleteAccessAccountAction(target.profileId);
              if (result.success) invalidateWorkspaceReadViews('/dashboard/permissions', '/dashboard/operations');
              setNotice(result.success ? '账号已删除' : result.error); setTarget(null);
            });
          }}>确认删除</Button></div>
      </DialogContent>
    </Dialog>
  </div>;
}

function AccountEditor({ account, initialTab, roles, warehouses, domesticWarehouses, close, complete }: {
  account: AccessAccountDto | null; initialTab: 'account' | 'password'; roles: AccessRoleDto[];
  warehouses: AccessWarehouseOptionDto[]; domesticWarehouses: DomesticWarehouseOption[];
  close: () => void; complete: (message: string) => void;
}) {
  const [tab, setTab] = useState(initialTab);
  const [name, setName] = useState(account?.displayName ?? '');
  const [phone, setPhone] = useState(account?.phone ?? '');
  const [roleId, setRoleId] = useState(account?.isSystemAdmin ? 'admin' : account?.roleId ?? '');
  const [password, setPassword] = useState('');
  const [generated, setGenerated] = useState(false);
  const [error, setError] = useState('');
  const [pending, start] = useTransition();
  const [discard, setDiscard] = useState(false);
  const role = roles.find((entry) => entry.roleId === roleId);
  const scopes = scopeSummary(role, warehouses, domesticWarehouses);
  return <Dialog open onOpenChange={(open) => {
    if (open || pending) return;
    if (password || name !== (account?.displayName ?? '') || phone !== (account?.phone ?? '') ||
      roleId !== (account?.isSystemAdmin ? 'admin' : account?.roleId ?? '')) setDiscard(true);
    else close();
  }}>
    <DialogContent className={styles.dialog}>
      <DialogTitle>{account ? '编辑账号' : '新增账号'}</DialogTitle>
      {account && <DetailTabs tabs={[{ key: 'account', label: '账号与角色' }, { key: 'password', label: '重置密码' }]}
        active={tab} onSelect={(key) => {
          const next = key === 'password' ? 'password' : 'account';
          setTab(next); setError('');
          if (next === 'account') setPassword('');
        }} ariaLabel="编辑账号页签" idPrefix="account-tab" panelIdPrefix="account-panel" />}
      <form className={styles.fields} role={account ? "tabpanel" : undefined}
        id={account ? `account-panel-${tab}` : undefined} aria-labelledby={account ? `account-tab-${tab}` : undefined} onSubmit={(event) => {
        event.preventDefault();
        start(async () => {
          const result = tab === 'password' && account ? await resetAccessPasswordAction({ profileId: account.profileId, password })
            : account ? await updateAccessAccountV3Action({ profileId: account.profileId, displayName: name, phone, roleId })
              : await createAccessAccountV3Action({ displayName: name, phone, password, roleId });
          if (result.success) complete(tab === 'password' ? '密码已重置' : '账号已保存');
          else setError(result.error);
        });
      }}>
        {tab === 'account' && <>
          <label><span className="required-label">姓名</span><Input autoComplete="name" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label><span className={!account || account.phone ? 'required-label' : undefined}>手机号</span><Input type="tel" autoComplete="tel" pattern="1[3-9][0-9]{9}" required={!account || !!account.phone} value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
          <label>分配角色<ChoiceField align="start" aria-label="分配角色" required disabled={account?.isSystemAdmin} value={roleId} onValueChange={setRoleId}>
            <option value="admin">系统管理员</option><option value="" disabled>请选择角色</option>{roles.map((r) => <option key={r.roleId} value={r.roleId}>{r.name}</option>)}
          </ChoiceField></label>
          {(role || roleId === 'admin') && <details key={roleId} className={styles.preview}>
            <summary>权限与数据范围 · {roleId === 'admin' ? '全部权限' : `${role?.permissions.length ?? 0} 项权限`}{scopes.length > 0 && ` · ${scopes.join(' · ')}`} <ChevronDown className="ice-chevron" aria-hidden /></summary>
            <div>{roleId === 'admin' ? '全站功能及全部数据范围' : <>
              {scopes.length > 0 && <p>{scopes.join(' · ')}</p>}
              {permissionGroups.map(({ label, permissions }) => {
                const granted = permissions.filter(({ code }) => role?.permissions.includes(code));
                return granted.length > 0 && <section key={label}><strong>{label}</strong><ul>{granted.map((p) => <li key={p.code}>{p.label}</li>)}</ul></section>;
              })}
            </>}</div>
          </details>}
        </>}
        {(!account || tab === 'password') && <div className={styles.passwordRow}>
          <label><span className="required-label">{account ? '新密码' : '初始密码'}</span><Input required minLength={8} maxLength={128} autoComplete="new-password" type={generated ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          {!account && <Button type="button" variant="outline" onClick={() => { setPassword(Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')); setGenerated(true); }}>随机生成</Button>}
        </div>}
        {error && <p className={surface.failure} role="alert">{error}</p>}
        <Button type="submit" disabled={pending}>{tab === 'password' ? '重置密码' : '保存账号'}</Button>
      </form>
      <Dialog open={discard} onOpenChange={setDiscard}><DialogContent><DialogTitle>放弃未保存的修改？</DialogTitle><DialogDescription>关闭后将丢弃当前表单的修改。</DialogDescription>
        <div className={styles.rowActions}><Button variant="outline" onClick={() => setDiscard(false)}>继续编辑</Button><Button variant="destructive" onClick={close}>放弃修改</Button></div>
      </DialogContent></Dialog>
    </DialogContent>
  </Dialog>;
}
