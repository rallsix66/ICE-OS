'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { ChevronDown } from 'lucide-react';
import { Checkbox, SearchField } from '@/ui/ice-v4/data-surface';
import { DetailTabs } from '@/ui/ice-v4/detail-tabs';
import tabs from './access.module.css';
import { useState, useTransition } from 'react';
import { ChoiceField } from '@/components/ui/choice-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { permissionGroups, permissionsCatalog, type AccessRoleType, type PermissionCode } from '../permissions-catalog';
import { deleteAccessRoleAction, saveAccessRoleV3Action, saveDomesticWarehouseOptionAction } from '../server/actions';
import { marketLabel, type AccessRoleDto, type AccessWarehouseOptionDto } from '../types';
import styles from './role-manager.module.css';

export const roleTypeLabels = { internal: '公司内部', domestic_warehouse: '外部 · 国内仓', factory: '外部 · 源头工厂' };
export type DomesticWarehouseOption = { code: string; name: string; isActive: boolean };
type Draft = Parameters<typeof saveAccessRoleV3Action>[0];

function roleDraft(role?: AccessRoleDto): Draft {
  return {
    roleId: role?.roleId ?? null, name: role?.name ?? '', description: role?.description ?? '',
    roleType: role?.roleType ?? 'internal', permissions: role?.permissions ?? [],
    overseasScope: role?.overseasScope ?? 'assigned', logisticsScope: role?.logisticsScope ?? 'assigned',
    procurementScope: role?.procurementScope ?? 'assigned', dispatchScope: role?.dispatchScope ?? 'all',
    warehouseIds: role?.warehouseIds ?? [], logisticsMarkets: role?.logisticsMarkets ?? [],
    domesticWarehouses: role?.domesticWarehouses ?? [], factories: role?.factories ?? [],
  };
}

function Choices({ options, value, onChange }: { options: { id: string; label: string }[]; value: string[]; onChange: (ids: string[]) => void }) {
  return <div className={styles.choices}>{options.map(({ id, label }) =>
    <Checkbox key={id} label={label} checked={value.includes(id)} onChange={(checked) =>
      onChange(checked ? [...value, id] : value.filter((item) => item !== id))} />
  )}</div>;
}

export function RoleManager({ roles, warehouses, markets, domesticWarehouses, factories }: {
  roles: AccessRoleDto[]; warehouses: AccessWarehouseOptionDto[]; markets: string[];
  domesticWarehouses: DomesticWarehouseOption[]; factories: string[];
}) {
  const router = useRouter();
  const [draft, setDraft] = useState(() => roleDraft(roles[0]));
  const [saved, setSaved] = useState(draft);
  const [tab, setTab] = useState<'permissions' | 'scope'>('permissions');
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState('');
  const [pending, start] = useTransition();
  const [confirmation, setConfirmation] = useState<{ title: string; text: string; run: () => void } | null>(null);
  const [warehouseName, setWarehouseName] = useState('');
  const [factoryName, setFactoryName] = useState('');
  const [addedWarehouses, setAddedWarehouses] = useState<DomesticWarehouseOption[]>([]);
  const [addedFactories, setAddedFactories] = useState<string[]>([]);
  const selected = roles.find(({ roleId }) => roleId === draft.roleId);
  const showsFactoryScope = draft.roleType === 'factory' && draft.permissions.includes('catalog.view');
  const showsProcurementScope = showsFactoryScope || draft.permissions.includes('procurement.view');
  const hasScope = showsProcurementScope || draft.permissions.some((code) =>
    code === 'inventory.overseas.view' || code === 'shipment.view' || code === 'dispatch.view');
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const update = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });

  function open(next: Draft, copy = false) {
    const run = () => { setDraft(next); setSaved(copy ? roleDraft() : next); setTab('permissions'); setMessage(''); };
    if (dirty) setConfirmation({ title: '放弃未保存的修改？', text: '当前角色的修改还未保存。', run });
    else run();
  }

  function changeType(roleType: AccessRoleType) {
    update({ ...roleDraft(), name: draft.name, description: draft.description, roleType,
      procurementScope: roleType === 'factory' ? 'factory' : 'assigned',
      dispatchScope: roleType === 'domestic_warehouse' ? 'warehouse' : 'all' });
  }

  function toggle(code: PermissionCode, checked: boolean) {
    const permission = permissionsCatalog.find((item) => item.code === code)!;
    const next = new Set(draft.permissions);
    if (checked) {
      next.add(code);
      if (permission.requires) next.add(permission.requires);
    } else {
      next.delete(code);
      for (const item of permissionsCatalog) if (item.requires === code) next.delete(item.code);
    }
    update({ permissions: [...next] });
  }

  return <>
    <nav className={tabs.tabs} data-segments="" aria-label="权限设置页签">
      <Link className={`${tabs.tab} ${tabs.tabActive}`} href="/dashboard/permissions" aria-current="page">角色管理</Link>
      <Link className={tabs.tab} href="/dashboard/permissions/accounts" onNavigate={(event) => {
        if (!dirty) return;
        event.preventDefault();
        setConfirmation({ title: '放弃未保存的修改？', text: '当前角色的修改还未保存。',
          run: () => router.push('/dashboard/permissions/accounts') });
      }}>账号管理</Link>
    </nav>
    <div className={styles.workspace}>
    <aside className={styles.sidebar} aria-label="角色列表">
      <div className={styles.sidebarHead}><h2>角色列表</h2><Button type="button" size="sm" onClick={() => open(roleDraft())} disabled={pending}>新增角色</Button></div>
      <SearchField ariaLabel="搜索角色" placeholder="搜索角色" value={query} onChange={setQuery} />
      {['公司内部', '外部合作方'].map((group, index) => <section key={group}>
        <h3>{group}</h3>
        {roles.filter((role) => (index === 0) === (role.roleType === 'internal') && role.name.includes(query.trim())).map((role) =>
          <button type="button" className={styles.role} aria-pressed={draft.roleId === role.roleId} key={role.roleId} disabled={pending} onClick={() => open(roleDraft(role))}>
            <span>{role.name}</span><small>{role.accountCount} 人</small>
          </button>)}
      </section>)}
    </aside>
    <form className={styles.editor} onSubmit={(event) => {
      event.preventDefault();
      start(async () => {
        const result = await saveAccessRoleV3Action(draft);
        if (!result.success) return setMessage(result.error);
        const next = roleDraft({ ...result.data, accountCount: selected?.accountCount ?? 0 });
        invalidateWorkspaceReadViews('/dashboard/permissions', '/dashboard/operations');
        setDraft(next); setSaved(next); setMessage('角色已保存');
      });
    }}>
      <div className={styles.toolbar}>
        <h2>{selected?.name ?? '新增角色'}</h2>
        {selected && <Button type="button" variant="outline" disabled={pending} onClick={() =>
          open({ ...roleDraft(selected), roleId: null, name: selected.name.slice(0, 16) + '（副本）' }, true)}>复制角色</Button>}
        {selected && !['buyer', 'finance', 'domestic_warehouse'].includes(selected.presetKey ?? '') && <Button type="button" variant="outline" disabled={pending} onClick={() =>
          setConfirmation({ title: '删除角色', text: `确定删除「${selected.name}」？`, run: () => start(async () => {
            const result = await deleteAccessRoleAction(selected.roleId);
            if (!result.success) return setMessage(result.error);
            invalidateWorkspaceReadViews('/dashboard/permissions', '/dashboard/operations');
            const next = roleDraft(); setDraft(next); setSaved(next); setMessage('角色已删除');
          }) })}>删除角色</Button>}
      </div>
      <div className={styles.fields}>
        <label><span className="required-label">角色名称</span><Input required maxLength={20} value={draft.name} onChange={(event) => update({ name: event.target.value })} /></label>
        <label>角色说明<Input maxLength={200} value={draft.description} onChange={(event) => update({ description: event.target.value })} /></label>
      </div>
      <section aria-labelledby="role-subject-type">
        <h3 id="role-subject-type">主体类型</h3>
        <div className={styles.types} role="radiogroup" aria-labelledby="role-subject-type">
          {(Object.keys(roleTypeLabels) as AccessRoleType[]).map((type) => <label key={type}>
            <input type="radio" name="roleType" className="sr-only" disabled={Boolean(draft.roleId) || pending}
              checked={draft.roleType === type} onChange={() => changeType(type)} />
            <span>{roleTypeLabels[type]}</span>
          </label>)}
        </div>
      </section>
      <DetailTabs tabs={[{ key: 'permissions', label: '功能权限' }, { key: 'scope', label: '数据范围' }]}
        active={tab} onSelect={(key) => setTab(key === 'scope' ? 'scope' : 'permissions')}
        ariaLabel="角色配置" idPrefix="role-tab" panelIdPrefix="role-panel" />
      {tab === 'permissions' ? <div className={styles.tree} role="tabpanel" id="role-panel-permissions" aria-labelledby="role-tab-permissions">{permissionGroups.map(({ label, permissions }) => {
        const allowed = permissions.filter((item) => item.roleTypes.some((type) => type === draft.roleType));
        if (allowed.length === 0) return null;
        const selectedCount = allowed.filter(({ code }) => draft.permissions.includes(code)).length;
        return <details key={label} open><summary>{label} <small>{selectedCount}/{allowed.length}</small><ChevronDown className="ice-chevron" aria-hidden /></summary>
          <Checkbox label="全选" checked={selectedCount === allowed.length}
            indeterminate={selectedCount > 0 && selectedCount < allowed.length}
            onChange={(checked) => update({ permissions: checked
              ? [...new Set([...draft.permissions, ...allowed.map(({ code }) => code)])]
              : draft.permissions.filter((code) => !allowed.some((item) => item.code === code)) })} />
          {allowed.map(({ code, label: caption, requires, sensitive }) => <div key={code} className={requires ? styles.child : undefined}>
            <Checkbox checked={draft.permissions.includes(code)} onChange={(checked) => toggle(code, checked)}
              label={<>{caption}{sensitive && <> <small className={sensitive === '金额' ? styles.amount : styles.stock}>{sensitive}</small></>}</>} />
          </div>)}
        </details>;
      })}</div> : <div className={styles.scopes} role="tabpanel" id="role-panel-scope" aria-labelledby="role-tab-scope">
        {!hasScope && <p className={styles.scopeEmpty}>当前勾选的权限无需额外配置数据范围。</p>}
        {draft.permissions.includes('inventory.overseas.view') && <section><h3>海外仓库</h3>
          <ChoiceField align="start" aria-label="海外仓范围" value={draft.overseasScope} onValueChange={(value) => update({ overseasScope: value === 'all' ? 'all' : 'assigned' })}><option value="all">全部海外仓</option><option value="assigned">指定海外仓</option></ChoiceField>
          {draft.overseasScope === 'assigned' && [...new Set(warehouses.map(({ marketKey }) => marketKey))].map((key) => <section key={key}>
            <h4>{marketLabel(key)}</h4><Choices options={warehouses.filter((w) => w.marketKey === key).map((w) => ({ id: w.warehouseId, label: w.name }))} value={draft.warehouseIds} onChange={(warehouseIds) => update({ warehouseIds })} />
          </section>)}
        </section>}
        {draft.permissions.includes('shipment.view') && <section><h3>物流市场</h3>
          <ChoiceField align="start" aria-label="物流市场范围" value={draft.logisticsScope} onValueChange={(value) => update({ logisticsScope: value === 'all' ? 'all' : 'assigned' })}><option value="all">全部物流市场</option><option value="assigned">指定物流市场</option></ChoiceField>
          {draft.logisticsScope === 'assigned' && <Choices options={markets.map((id) => ({ id, label: id }))} value={draft.logisticsMarkets} onChange={(logisticsMarkets) => update({ logisticsMarkets })} />}
        </section>}
        {showsProcurementScope && <section><h3>{draft.roleType === 'factory' ? '生产工厂' : '采购单范围'}</h3>
          {draft.roleType === 'factory' ? <>
            <p>指定生产工厂</p><Choices options={[...new Set([...factories, ...addedFactories, ...draft.factories])].map((id) => ({ id, label: id }))} value={draft.factories} onChange={(value) => update({ factories: value })} />
            <div className={styles.toolbar}><Input aria-label="工厂名称" placeholder="工厂名称" value={factoryName} onChange={(e) => setFactoryName(e.target.value)} /><Button type="button" variant="outline" disabled={!factoryName.trim()} onClick={() => {
              const name = factoryName.trim(); setAddedFactories([...addedFactories, name]); update({ factories: [...new Set([...draft.factories, name])] }); setFactoryName('');
            }}>添加工厂</Button></div>
          </> : <ChoiceField align="start" aria-label="采购单范围" value={draft.procurementScope} onValueChange={(value) => update({ procurementScope: value === 'all' ? 'all' : 'assigned' })}><option value="all">全部采购单</option><option value="assigned">仅指派给本人</option></ChoiceField>}
        </section>}
        {draft.permissions.includes('dispatch.view') && <section><h3>国内发货范围</h3>
          <ChoiceField align="start" aria-label="国内发货范围" disabled={draft.roleType === 'domestic_warehouse'} value={draft.dispatchScope} onValueChange={(value) => update({ dispatchScope: value === 'all' ? 'all' : 'warehouse' })}><option value="all">全部国内发货单</option><option value="warehouse">指定国内仓</option></ChoiceField>
          {draft.dispatchScope === 'warehouse' && <>
            <Choices options={[...new Map([...domesticWarehouses, ...addedWarehouses].map((w) => [w.code, w])).values()].filter((w) => w.isActive || draft.domesticWarehouses.includes(w.code)).map((w) => ({ id: w.code, label: w.name }))} value={draft.domesticWarehouses} onChange={(value) => update({ domesticWarehouses: value })} />
            <div className={styles.toolbar}><Input aria-label="国内仓名称" placeholder="国内仓名称" maxLength={60} value={warehouseName} onChange={(e) => setWarehouseName(e.target.value)} /><Button type="button" variant="outline" disabled={pending || !warehouseName.trim()} onClick={() => start(async () => {
              const option = { code: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''), name: warehouseName.trim(), isActive: true };
              const result = await saveDomesticWarehouseOptionAction(option);
              if (!result.success) return setMessage(result.error);
              setAddedWarehouses([...addedWarehouses, option]); update({ domesticWarehouses: [...draft.domesticWarehouses, option.code] }); setWarehouseName('');
            })}>添加国内仓</Button></div>
          </>}
        </section>}
      </div>}
      <footer className={styles.toolbar}><Button type="submit" disabled={pending || !dirty}>保存角色</Button>{message && <span role="status">{message}</span>}</footer>
    </form>
    <Dialog open={confirmation !== null} onOpenChange={(open) => { if (!open) setConfirmation(null); }}>
      <DialogContent><DialogTitle>{confirmation?.title}</DialogTitle><DialogDescription>{confirmation?.text}</DialogDescription>
        <div className={styles.toolbar}><Button variant="outline" onClick={() => setConfirmation(null)}>取消</Button><Button variant="destructive" onClick={() => { confirmation?.run(); setConfirmation(null); }}>确认</Button></div>
      </DialogContent>
    </Dialog>
  </div></>;
}
