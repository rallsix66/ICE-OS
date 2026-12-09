# CRM 商品库存与货值接口 v1

CRM 后端通过 HTTPS 调用 ICEOS，取得每个标准商品的国内实物库存、海外实物库存和剩余在途数量，以及各自的人民币货值。一行对应一个已发布商品，商品即使没有库存记录也可出现在列表中。

支持 MCP 的客户端可使用同一专用成员和令牌查询相同数据。[MCP 接入说明](./iceos-inventory-mcp.md)

## 调用

`GET /api/integrations/crm/v1/product-inventory`

请求头使用 `Authorization: Bearer <token>`。令牌由 ICEOS Web 服务与 CRM 后端持有。以下命令使用 Bash 环境变量，`ICEOS_URL` 填 ICEOS 站点地址，`ICEOS_CRM_API_TOKEN` 由双方管理员私下交付。

```bash
curl --get "$ICEOS_URL/api/integrations/crm/v1/product-inventory" \
  -H "Authorization: Bearer $ICEOS_CRM_API_TOKEN" \
  --data-urlencode "iceCode=WM0043"
```

| 参数 | 用途 |
| --- | --- |
| `iceCode` | 可选。按 ICE 标准货号精确查询，区分大小写。查询不到时返回 HTTP 200、`total: 0` 和空数组。 |
| `page` | 可选。从 1 开始，默认第 1 页，每页 50 个商品。同步完整目录时，依次取到最后一页。 |

响应最外层的 `products` 是本页商品数组，`total` 是本次筛选命中的商品总数，`page` 和 `pageSize` 是页码和每页条数。CRM 可以用 `itemId` 保存对应关系，用 `iceCode` 在已知货号时定位商品，用 `nameCn` 展示中文名称。

以下是虚构商品的单品查询示例，国内库存在已读快照中为零，海外仓有 12 件，在途有 5 件。

```json
{
  "page": 1,
  "pageSize": 50,
  "total": 1,
  "products": [{
    "itemId": "24150400-9763-40a6-9a11-2f9871b81246",
    "iceCode": "DEMO001",
    "nameCn": "示例商品",
    "domestic": {
      "quantity": 0, "status": "known", "valueCny": "0", "valueStatus": "known",
      "fileDates": ["2026-12-05"]
    },
    "overseas": {
      "quantity": 12, "status": "known", "valueCny": "36", "valueStatus": "known",
      "unit": "件", "unitConflict": false, "observedAt": "2026-12-07T01:00:00Z"
    },
    "inTransit": {
      "quantity": 5, "status": "known", "valueCny": "14.5", "valueStatus": "known",
      "observedAt": "2026-12-07T01:05:00Z"
    }
  }]
}
```

## CRM 页面怎么展示

| 商品字段 | 数量 | 货值口径 |
| --- | --- | --- |
| `domestic` 国内 | 已确认归属该产品的聚水潭冻结快照实际库存 | 按 ICEOS 采用进货价估算 |
| `overseas` 海外 | 专用账号获授仓库内，该商品的实物库存 | 按 ICEOS 采用进货价估算 |
| `inTransit` 在途 | 专用账号获授物流市场内，已关联到该商品的剩余在途量 | 逐条按 ICEOS 发货适用进货价估值后汇总 |

三个来源分别展示。每个来源的 `quantity` 是数量，`status` 表示数量完整性。有相应金额权限时，`valueCny` 是人民币十进制字符串或 `null`，`valueStatus` 表示金额完整性。金额采用 ICEOS 的进货价口径，不含运费。

| 返回结果 | 建议显示 |
| --- | --- |
| `known` 且数值为 0 | 显示 0。 |
| `partial` | 显示已知小计并标注“部分已知”。 |
| `unknown` 或数值为 `null` | 显示“待核”或“暂无数据”。 |
| 某来源字段缺省 | 该账号没有这项数据的查看权限，隐藏这一栏。 |
| 来源存在但没有 `valueCny` 字段 | 该来源未授予金额权限，仅展示数量。 |

客户端可以按来源显示数据时间。国内的 `fileDates` 来自快照文件日期，海外的 `observedAt` 为该商品最近的海外观测时间，在途的 `observedAt` 来自最近成功读取的物流快照。

例如，同一商品有两个海外仓，一个有 5 件，另一个的实物数空白，接口返回 5 件的已知小计，数量和对应货值均标为 `partial`。在途按已关联货票计算；有成功快照且该产品无已关联明细时为 0，所有已关联明细均待核时数量为 `null`。

## ICEOS 端开通

1. 管理员准备一个启用的普通专用成员，开启商品库查看。按双方约定配置国内库存、海外库存、物流在途以及三项各自的金额查看权限。要完整显示三列数量和三列货值，请授予这六项权限。
2. 为专用成员选择允许同步的海外仓库和物流市场。国内库存按 ICEOS 现有的国内快照范围读取。CRM 后端获得的是该专用成员的范围，CRM 内各销售人员的可见范围由 CRM 后端控制。
3. 在 ICEOS **Web 服务**配置 `ICEOS_CRM_PROFILE_ID`（专用成员的 `public.profiles.id`）和 `ICEOS_CRM_API_TOKEN`（随机生成的服务令牌）。在 CRM 后端配置相同的令牌；更换令牌时同步更新两端。重新加载 Web 服务环境后，再用上面的请求验证。

管理员可运行以下只读查询，按专用账号的登录邮箱查到对应的 profile UUID。

```sql
SELECT m.ice_user_id
FROM p0_02_meta.ice_auth_user_map AS m
JOIN p0_02_auth."user" AS u ON u.id = m.auth_user_id
WHERE u.email = 'crm-account@example.com';
```

## 错误处理

| HTTP 状态 | `error` | CRM 的处理 |
| --- | --- | --- |
| 400 | `invalid_query` | 检查参数名、货号、页码及重复参数。 |
| 401 | `unauthorized` | 检查后端配置的 Bearer 令牌。 |
| 403 | `forbidden` | 请 ICEOS 管理员核对专用成员的状态与权限。 |
| 503 | `service_unavailable` | 稍后重试；首次接入时核对 Web 服务配置。页面保留上次成功读取时间，避免把读取失败显示为缺货。 |
