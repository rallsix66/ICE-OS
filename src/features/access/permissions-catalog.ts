export const roleTypes = ["internal", "domestic_warehouse", "factory"] as const;
export type AccessRoleType = typeof roleTypes[number];

export const permissionsCatalog = [
  { code: "overview.view", label: "查看经营总览", requires: null, sensitive: null, roleTypes: ["internal"] },
  { code: "catalog.view", label: "查看商品基础资料", requires: null, sensitive: null, roleTypes: ["internal", "domestic_warehouse", "factory"] },
  { code: "catalog.view_cost", label: "查看商品成本价", requires: "catalog.view", sensitive: "金额", roleTypes: ["internal"] },
  { code: "catalog.edit", label: "维护商品资料（编辑与采用新品）", requires: "catalog.view", sensitive: null, roleTypes: ["internal"] },
  { code: "procurement.view", label: "查看采购单", requires: null, sensitive: null, roleTypes: ["internal", "factory"] },
  { code: "procurement.create", label: "新建采购单", requires: "procurement.view", sensitive: null, roleTypes: ["internal"] },
  { code: "procurement.fill_date", label: "填写预计交期", requires: "procurement.view", sensitive: null, roleTypes: ["internal", "factory"] },
  { code: "procurement.invoice", label: "维护开票状态", requires: "procurement.view", sensitive: null, roleTypes: ["internal"] },
  { code: "procurement.view_price", label: "查看采购单价", requires: "procurement.view", sensitive: "金额", roleTypes: ["internal", "factory"] },
  { code: "inventory.domestic.view", label: "国内库存·查看与历史快照", requires: null, sensitive: "库存", roleTypes: ["internal"] },
  { code: "inventory.domestic.value", label: "国内库存·查看货值", requires: "inventory.domestic.view", sensitive: "金额", roleTypes: ["internal"] },
  { code: "inventory.overseas.view", label: "海外库存·查看与历史快照", requires: null, sensitive: "库存", roleTypes: ["internal"] },
  { code: "inventory.overseas.value", label: "海外库存·查看货值", requires: "inventory.overseas.view", sensitive: "金额", roleTypes: ["internal"] },
  { code: "inventory.overseas.suggest_mapping", label: "海外库存·提交 SKU 对应建议", requires: "inventory.overseas.view", sensitive: null, roleTypes: ["internal"] },
  { code: "inventory.overseas.confirm_mapping", label: "海外库存·确认 SKU 对应", requires: "inventory.overseas.view", sensitive: null, roleTypes: ["internal"] },
  { code: "dispatch.view", label: "查看发货单与历史", requires: null, sensitive: null, roleTypes: ["internal", "domestic_warehouse"] },
  { code: "dispatch.manage", label: "建单、修改、下发与维护路线", requires: "dispatch.view", sensitive: null, roleTypes: ["internal"] },
  { code: "dispatch.warehouse_work", label: "仓库作业（确认版本/填出库/传送货单）", requires: "dispatch.view", sensitive: null, roleTypes: ["internal", "domestic_warehouse"] },
  { code: "dispatch.confirm_outbound", label: "确认出库", requires: "dispatch.view", sensitive: null, roleTypes: ["internal", "domestic_warehouse"] },
  { code: "dispatch.outbound_register", label: "出库资料登记", requires: "dispatch.view", sensitive: null, roleTypes: ["internal"] },
  { code: "shipment.view", label: "查看在途货票", requires: null, sensitive: null, roleTypes: ["internal"] },
  { code: "shipment.view_value", label: "查看在途单价与货值", requires: "shipment.view", sensitive: "金额", roleTypes: ["internal"] },
  { code: "shipment.edit", label: "编辑货票资料、关联商品与合票", requires: "shipment.view", sensitive: null, roleTypes: ["internal"] },
  { code: "operations.view_self", label: "查看本人操作记录", requires: null, sensitive: null, roleTypes: ["internal"] },
  { code: "sync.view", label: "查看数据同步状态", requires: null, sensitive: null, roleTypes: ["internal"] },
] as const;

export type PermissionCode = typeof permissionsCatalog[number]["code"];

export const permissionGroups = ([
  ['经营总览', /^overview\./],
  ['ICE 商品库', /^catalog\./],
  ['采购下单', /^procurement\./],
  ['商品库存', /^inventory\./],
  ['国内发货', /^dispatch\./],
  ['物流在途', /^shipment\./],
  ['记录与同步', /^(operations|sync)\./],
] as const).map(([label, pattern]) => ({
  label,
  permissions: permissionsCatalog.filter(({ code }) => pattern.test(code)),
}));
