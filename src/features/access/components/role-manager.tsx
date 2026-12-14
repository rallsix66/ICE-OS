'use client';

import { ArrowUpRight, Boxes, Plus, Trash2, Truck, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type FormEvent } from 'react';

import { DetailTabs } from '@/ui/ice-v4/detail-tabs';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { deleteAccessRoleAction, saveAccessRoleAction } from '../server/actions';
import type { AccessRoleDto } from '../types';
import shared from './access.module.css';
import styles from './role-manager.module.css';

const TABS = [
  { key: 'menus', label: '菜单权限' },
  { key: 'functions', label: '功能权限' },
  { key: 'data', label: '数据权限' },
] as const;

const READ_ONLY_MENUS = [
  { key: 'canViewProcurement', id: 'role-can-view-procurement', title: '采购下单', hint: '进入采购下单。' },
  { key: 'canViewDomesticDispatch', id: 'role-can-view-domestic-dispatch', title: '国内发货', hint: '进入国内发货。' },
  { key: 'canViewCatalog', id: 'role-can-view-catalog', title: 'ICE 商品库', hint: '查看商品的基本资料。' },
  { key: 'canViewOperations', id: 'role-can-view-operations', title: '操作记录', hint: '查看自己提交的库存 SKU 对应建议及处理结果。' },
  { key: 'canViewSync', id: 'role-can-view-sync', title: '数据同步', hint: '查看各数据来源的同步状态。' },
] as const;

function roleSettings(role: AccessRoleDto | undefined) {
  return {
    name: role?.name ?? '',
    description: role?.description ?? '',
    canViewInventory: role?.canViewInventory ?? true,
    canViewAmount: role?.canViewAmount ?? false,
    canViewDomesticInventory: role?.canViewDomesticInventory ?? false,
    canViewDomesticInventoryValue: role?.canViewDomesticInventoryValue ?? false,
    canSuggestInventoryMapping: role?.canSuggestInventoryMapping ?? false,
    canViewShipment: role?.canViewShipment ?? false,
    canViewShipmentValue: role?.canViewShipmentValue ?? false,
    canViewCatalog: role?.canViewCatalog ?? false,
    canViewOperations: role?.canViewOperations ?? false,
    canViewSync: role?.canViewSync ?? false,
    canViewProcurement: role?.canViewProcurement ?? false,
    canViewDomesticDispatch: role?.canViewDomesticDispatch ?? false,
  };
}

export function RoleManager({
  roles,
  accountsHref,
}: {
  roles: AccessRoleDto[];
  accountsHref: string;
}) {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState<string | null>(roles[0]?.roleId ?? null);
  const [tab, setTab] = useState<string>('menus');
  const [draft, setDraft] = useState<ReturnType<typeof roleSettings> | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [saving, startSave] = useTransition();
  const [deleting, startDelete] = useTransition();
  const [deletedRoleIds, setDeletedRoleIds] = useState<string[]>([]);
  // Keep the newly saved role selectable while the server list refreshes.
  const [savedRole, setSavedRole] = useState<AccessRoleDto | null>(null);

  const pending = saving || deleting;
  const displayedRoles = roles.filter((role) => !deletedRoleIds.includes(role.roleId));
  if (savedRole) {
    const index = displayedRoles.findIndex((role) => role.roleId === savedRole.roleId);
    if (index === -1) {
      displayedRoles.push(savedRole);
    } else if ((displayedRoles[index].updatedAt ?? '') < (savedRole.updatedAt ?? '')) {
      displayedRoles[index] = { ...savedRole, accountCount: displayedRoles[index].accountCount };
    }
  }
  const selected = displayedRoles.find((role) => role.roleId === selectedId);
  const creating = selectedId === null;
  const warehouseOnly = selected?.presetKey === 'domestic_warehouse';
  const scmPreset = selected?.presetKey === 'buyer' || selected?.presetKey === 'finance' || warehouseOnly;
  const original = roleSettings(selected);
  const values = draft ?? original;
  const dirty = values.name !== original.name
    || values.description !== original.description
    || values.canViewInventory !== original.canViewInventory
    || values.canViewAmount !== original.canViewAmount
    || values.canViewDomesticInventory !== original.canViewDomesticInventory
    || values.canViewDomesticInventoryValue !== original.canViewDomesticInventoryValue
    || values.canSuggestInventoryMapping !== original.canSuggestInventoryMapping
    || values.canViewShipment !== original.canViewShipment
    || values.canViewShipmentValue !== original.canViewShipmentValue
    || READ_ONLY_MENUS.some(({ key }) => values[key] !== original[key]);
  const roleAccountsHref = selectedId ? `${accountsHref}?role=${encodeURIComponent(selectedId)}` : accountsHref;

  function canLeaveEditor() {
    return !pending && (!dirty || window.confirm('放弃当前角色尚未保存的修改？'));
  }

  function selectRole(roleId: string | null) {
    if (roleId === selectedId || !canLeaveEditor()) return;
    setSelectedId(roleId);
    setDraft(null);
    setNotice(null);
    setTab('menus');
  }

  function updateSettings(next: ReturnType<typeof roleSettings>) {
    setDraft(next);
    setNotice(null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !values.name.trim() || (!creating && !dirty)) return;
    setNotice(null);
    startSave(async () => {
      const result = await saveAccessRoleAction({ roleId: selectedId, ...values });
      if (!result.success) {
        setNotice({ tone: 'error', text: result.error });
        return;
      }
      setSavedRole({ ...result.data, accountCount: selected?.accountCount ?? 0 });
      setSelectedId(result.data.roleId);
      setDraft(null);
      setNotice({
        tone: 'ok',
        text: creating ? `已新增角色「${result.data.name}」。` : '已保存角色权限。',
      });
      invalidateWorkspaceReadViews('/dashboard/permissions', '/dashboard/operations', '/dashboard/integrations');
      router.refresh();
    });
  }

  function deleteRole() {
    if (pending || !selected || selected.accountCount > 0) return;
    const draftWarning = dirty ? ' 当前未保存的修改也会丢失。' : '';
    if (!window.confirm(`确定删除角色「${selected.name}」？${draftWarning}`)) return;
    setNotice(null);
    startDelete(async () => {
      const result = await deleteAccessRoleAction(selected.roleId);
      if (!result.success) {
        setNotice({ tone: 'error', text: result.error });
        router.refresh();
        return;
      }
      setDeletedRoleIds((ids) => [...ids, selected.roleId]);
      if (savedRole?.roleId === selected.roleId) setSavedRole(null);
      setSelectedId(displayedRoles.find((role) => role.roleId !== selected.roleId)?.roleId ?? null);
      setDraft(null);
      setTab('menus');
      setNotice({ tone: 'ok', text: `已删除角色「${selected.name}」。` });
      invalidateWorkspaceReadViews('/dashboard/permissions', '/dashboard/operations', '/dashboard/integrations');
      router.refresh();
    });
  }

  return (
    <div className={styles.workspace} data-testid="access-roles">
      <aside className={styles.sidebar} aria-label="角色列表">
        <div className={styles.sidebarHeading}>
          <h2>角色列表</h2>
          <button
            type="button"
            className={shared.secondaryButton}
            onClick={() => selectRole(null)}
            disabled={creating || pending}
            data-testid="role-create"
          >
            <Plus size={16} aria-hidden="true" />
            新增角色
          </button>
        </div>
        {displayedRoles.length === 0 ? <p className={styles.sidebarEmpty}>暂无角色</p> : null}
        <ul className={styles.roles}>
          {displayedRoles.map((role) => (
            <li key={role.roleId}>
              <button
                type="button"
                className={styles.role}
                onClick={() => selectRole(role.roleId)}
                disabled={pending}
                aria-current={role.roleId === selectedId ? 'true' : undefined}
                data-testid="role-item"
                data-role-name={role.name}
              >
                <UsersRound size={17} aria-hidden="true" />
                <span className={styles.roleName}>{role.name}</span>
                <span className={styles.count}>{role.accountCount} 个账号</span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <form className={styles.editor} aria-labelledby="role-editor-title" onSubmit={submit} aria-busy={pending}>
        <header className={styles.editorHeader}>
          <div>
            <h2 id="role-editor-title">{creating ? '新增角色' : selected?.name}</h2>
            <p>{creating ? '保存后可在账号管理中将角色分配给成员。' : '保存后将应用于使用该角色的账号。'}</p>
          </div>
          {selected ? (
            <div className={shared.actions}>
              <Link
                className={shared.secondaryButton}
                href={roleAccountsHref}
                aria-disabled={pending || undefined}
                tabIndex={pending ? -1 : undefined}
                onNavigate={(event) => { if (!canLeaveEditor()) event.preventDefault(); }}
                data-testid="role-accounts-link"
              >
                查看该角色账号 <ArrowUpRight size={14} aria-hidden="true" />
              </Link>
              <button
                type="button"
                className={shared.dangerButton}
                onClick={deleteRole}
                disabled={pending || scmPreset || selected.accountCount > 0}
                aria-describedby={selected.accountCount > 0 ? 'role-delete-blocked' : undefined}
                data-testid="role-delete"
              >
                <Trash2 size={14} aria-hidden="true" />
                {deleting ? '删除中…' : '删除角色'}
              </button>
            </div>
          ) : null}
          {selected && selected.accountCount > 0 ? (
            <p className={styles.deleteHint} id="role-delete-blocked">请先为使用此角色的账号更换角色，停用账号也需要更换。</p>
          ) : null}
        </header>

        <div className={styles.roleDetails}>
          <label className={shared.field}>
            <span className={shared.label + " required-label"}>角色名称</span>
            <input
              className={shared.input}
              value={values.name}
              maxLength={20}
              required
              disabled={pending}
              placeholder="例如：仓库负责人"
              onChange={(event) => updateSettings({ ...values, name: event.target.value })}
              data-testid="role-name"
            />
          </label>
          <label className={shared.field}>
            <span className={shared.label}>角色说明（可选）</span>
            <textarea
              className={`${shared.input} ${styles.description}`}
              value={values.description}
              maxLength={200}
              rows={1}
              disabled={pending}
              placeholder="写清这个角色负责什么"
              onChange={(event) => updateSettings({ ...values, description: event.target.value })}
              data-testid="role-description"
            />
          </label>
        </div>

        <DetailTabs
          tabs={TABS}
          active={tab}
          onSelect={setTab}
          ariaLabel="角色权限配置"
          idPrefix="role-permission-tab"
          panelIdPrefix="role-permission-panel"
          testIdPrefix="role-permission-tab"
        />

        <div className={styles.tabPanels}>
          <div
            id="role-permission-panel-menus"
            aria-labelledby="role-permission-tab-menus"
            role="tabpanel"
            aria-hidden={tab !== 'menus'}
          >
            <div className={styles.tabContent}>
              <section className={styles.permissionGroup} aria-label="商品库存">
                <h3><Boxes size={18} aria-hidden="true" /> 商品库存</h3>
                <Permission
                  id="role-can-view-domestic-inventory"
                  title="国内库存"
                  hint="查看聚水潭国内库存快照。"
                  checked={values.canViewDomesticInventory}
                  disabled={pending || warehouseOnly}
                  onChange={(checked) => updateSettings({
                    ...values,
                    canViewDomesticInventory: checked,
                    canViewDomesticInventoryValue: checked && values.canViewDomesticInventoryValue,
                  })}
                />
                <Permission
                  id="role-can-view-inventory"
                  title="海外库存"
                  hint="查看账号获授海外仓的库存明细、商品汇总和历史快照。"
                  checked={values.canViewInventory}
                  disabled={pending || warehouseOnly}
                  onChange={(checked) => updateSettings({
                    ...values,
                    canViewInventory: checked,
                    canViewAmount: checked && values.canViewAmount,
                    canSuggestInventoryMapping: checked && values.canSuggestInventoryMapping,
                  })}
                />
              </section>
              <section className={styles.permissionGroup} aria-label="业务菜单">
                <h3>业务菜单</h3>
                <Permission
                  id="role-can-view-shipment"
                  title="物流在途"
                  hint="查看账号获授物流市场的货票。"
                  checked={values.canViewShipment}
                  disabled={pending || warehouseOnly}
                  onChange={(checked) => updateSettings({
                    ...values,
                    canViewShipment: checked,
                    canViewShipmentValue: checked && values.canViewShipmentValue,
                  })}
                />
                {READ_ONLY_MENUS.map(({ key, id, title, hint }) => (
                  <Permission
                    key={key}
                    id={id}
                    title={title}
                    hint={hint}
                    checked={values[key]}
                    disabled={pending || warehouseOnly}
                    onChange={(checked) => updateSettings({ ...values, [key]: checked })}
                  />
                ))}
              </section>
              <p className={styles.permissionHint}>经营总览是默认首页。权限设置由系统管理员管理。</p>
            </div>
          </div>

          <div
            id="role-permission-panel-functions"
            aria-labelledby="role-permission-tab-functions"
            role="tabpanel"
            aria-hidden={tab !== 'functions'}
          >
            <div className={styles.tabContent}>
              <section className={styles.permissionGroup} aria-label="国内供应链操作">
                <h3><Truck size={18} aria-hidden="true" /> 国内供应链</h3>
                <div className={styles.scopeGrid}>
                  <div>
                    <strong>采购下单</strong>
                    <p>管理员下达采购单，采购负责人填写交期，财务维护开票状态。</p>
                  </div>
                  <div>
                    <strong>国内发货</strong>
                    <p>运营安排并下发，外协国内仓填写出库资料，管理员确认出库和补录运单号。</p>
                  </div>
                </div>
              </section>
              <section className={styles.permissionGroup} aria-label="海外库存操作">
                <h3><Boxes size={18} aria-hidden="true" /> 海外库存</h3>
                <Permission
                  id="role-can-suggest-mapping"
                  title="提交库存 SKU 对应建议"
                  hint={values.canViewInventory ? '可向管理员提交授权仓内未对应 SKU 的商品建议。' : '请先开启海外库存。'}
                  checked={values.canSuggestInventoryMapping}
                  disabled={pending || warehouseOnly || !values.canViewInventory}
                  onChange={(checked) => updateSettings({ ...values, canSuggestInventoryMapping: checked })}
                />
              </section>
            </div>
          </div>

          <div
            id="role-permission-panel-data"
            aria-labelledby="role-permission-tab-data"
            role="tabpanel"
            aria-hidden={tab !== 'data'}
          >
            <div className={styles.tabContent}>
              <section className={styles.permissionGroup} aria-label="金额可见性">
                <h3>金额可见性</h3>
                <Permission
                  id="role-can-view-domestic-amount"
                  title="国内库存金额"
                  hint={values.canViewDomesticInventory ? '查看国内库存的估算货值。' : '请先开启国内库存。'}
                  checked={values.canViewDomesticInventoryValue}
                  disabled={pending || warehouseOnly || !values.canViewDomesticInventory}
                  onChange={(checked) => updateSettings({ ...values, canViewDomesticInventoryValue: checked })}
                />
                <Permission
                  id="role-can-view-amount"
                  title="海外库存金额"
                  hint={values.canViewInventory ? '查看授权海外仓库存的估算货值。' : '请先开启海外库存。'}
                  checked={values.canViewAmount}
                  disabled={pending || warehouseOnly || !values.canViewInventory}
                  onChange={(checked) => updateSettings({ ...values, canViewAmount: checked })}
                />
                <Permission
                  id="role-can-view-shipment-value"
                  title="查看在途货值"
                  hint={values.canViewShipment ? '显示授权物流市场的发货单价与在途货值。' : '请先开启物流在途。'}
                  checked={values.canViewShipmentValue}
                  disabled={pending || warehouseOnly || !values.canViewShipment}
                  onChange={(checked) => updateSettings({ ...values, canViewShipmentValue: checked })}
                />
              </section>
              <section className={styles.permissionGroup} aria-label="账号数据范围">
                <h3>账号数据范围</h3>
                <div className={styles.scopeGrid}>
                  <div>
                    <Boxes size={16} aria-hidden="true" />
                    <strong>海外库存仓库</strong>
                    <p>决定成员能查看哪些海外仓的库存。</p>
                  </div>
                  <div>
                    <Truck size={16} aria-hidden="true" />
                    <strong>物流市场</strong>
                    <p>决定成员能查看哪些市场的在途货票。</p>
                  </div>
                  <div>
                    <strong>采购单范围</strong>
                    <p>采购负责人看分配给自己的订单，管理员和财务看全部采购单。</p>
                  </div>
                  <div>
                    <strong>国内发货范围</strong>
                    <p>外协国内仓只看已下发到本仓的订单和出库历史。</p>
                  </div>
                </div>
                <p className={styles.scopeNote}>在账号管理中可为同一角色下的不同成员分别分配范围。</p>
              </section>
            </div>
          </div>
        </div>

        <footer className={styles.editorFooter}>
          <div role="status" aria-live="polite">
            {notice ? (
              <span
                className={notice.tone === 'ok' ? styles.success : styles.error}
                data-testid="role-notice"
              >
                {notice.text}
              </span>
            ) : dirty ? <span className={shared.muted}>有未保存的修改</span> : null}
          </div>
          <div className={shared.actions}>
            {creating && displayedRoles[0] ? (
              <button type="button" className={shared.secondaryButton} onClick={() => selectRole(displayedRoles[0].roleId)} disabled={pending}>
                取消
              </button>
            ) : !creating ? (
              <button
                type="button"
                className={shared.secondaryButton}
                onClick={() => { setDraft(null); setNotice(null); }}
                disabled={pending || !dirty}
              >
                还原修改
              </button>
            ) : null}
            <button
              type="submit"
              className={shared.primaryButton}
              disabled={pending || !values.name.trim() || (!creating && !dirty)}
              data-testid="role-save"
            >
              {saving ? '保存中…' : creating ? '创建角色' : '保存权限'}
            </button>
          </div>
        </footer>
      </form>
    </div>
  );
}

function Permission({
  id,
  title,
  hint,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  title: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={styles.permissionRow} data-disabled={disabled || undefined}>
      <span>
        <strong id={`${id}-label`}>{title}</strong>
        <span className={styles.permissionHint} id={`${id}-hint`}>{hint}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        className={styles.switch}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        data-testid={id}
      />
    </label>
  );
}
