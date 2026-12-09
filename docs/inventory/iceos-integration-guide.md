# ICEOS 商品库存接入指南 v1

CRM 和其他业务系统可通过 REST API 查询库存，AI 客户端可通过 MCP 调用库存工具。两个入口都可按标准货号查一款商品，或分页读取已发布商品，返回授权范围内的国内实物库存、海外实物库存、剩余在途数量及对应的人民币估算货值。

## 1. 地址和认证

| 接入方式 | 地址 | 用途 |
| --- | --- | --- |
| REST API | `GET /api/integrations/crm/v1/product-inventory` | 直接返回 JSON，适合 CRM 后端等业务系统。 |
| MCP | `POST /api/integrations/mcp` | 通过 Streamable HTTP 连接，调用只读工具 `get_product_inventory`。 |

对接时由 ICEOS 管理员提供实际 HTTPS 地址和服务令牌。本文中的 `https://iceos.example.com`、商品和金额均为示例。每次请求发送 `Authorization: Bearer <令牌>`。令牌由调用方的服务端或 MCP 客户端保存。

两个入口共用同一个专用成员及其有效权限。该成员必须启用，具有商品库查看权限，以及三类库存中至少一项查看权限。数量和货值按来源授权，海外数据还受仓库清单限制，在途数据受物流市场清单限制。ICEOS 管理员可在「接口管理」查看当前开通范围。

## 2. REST API 快速试查

先将 `ICEOS_URL` 设为实际接入地址，并向运行命令的环境提供 `ICEOS_CRM_API_TOKEN`。将示例货号换成该实例中的实际标准货号。

```bash
curl --get "$ICEOS_URL/api/integrations/crm/v1/product-inventory" \
  -H "Authorization: Bearer $ICEOS_CRM_API_TOKEN" \
  --data-urlencode "iceCode=DEMO001"
```

REST 可将 OpenAPI 3.1 文件导入支持该格式的 API 客户端。导入后替换服务地址，并配置 Bearer 令牌。[下载 REST OpenAPI 定义](./iceos-product-inventory.openapi.json)

## 3. MCP 快速试查

在客户端添加一个 Streamable HTTP 服务，填入实际站点的 `/api/integrations/mcp` 地址并配置 Bearer 令牌。以 Codex 为例，将令牌通过环境变量提供给 Codex，配置文件仅填写该变量名。保存后重启，在会话中输入 `/mcp` 查看连接。 [Codex MCP 配置文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

```toml
[mcp_servers.iceos_inventory]
url = "https://iceos.example.com/api/integrations/mcp"
bearer_token_env_var = "ICEOS_CRM_API_TOKEN"
```

配置完成后，可以直接问“请用 ICEOS 查货号 DEMO001，分别列出国内、海外和在途库存的数量、货值和数据时间。”使用 MCP SDK 的开发者先通过 `tools/list` 找到工具，再通过 `tools/call` 调用。下面是调用的 `params`。 [MCP 工具调用规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

```json
{
  "name": "get_product_inventory",
  "arguments": { "iceCode": "DEMO001" }
}
```

从工具结果的 `structuredContent` 读取商品数据。只读取文本的客户端可解析 `content` 中的 JSON 文本。MCP 请求携带 `Origin` 时，其值须与 ICEOS 配置的站点来源一致。

## 4. 两种方式共用的参数和结果

REST 通过 URL 查询参数传参，MCP 通过 `arguments` 传参。
两种方式都按下列参数查询，并返回固定结构。每个库存来源分别控制查看和货值权限，数量、状态、单位与日期等返回字段随获授权的来源一起提供。

| 参数 | 规则 |
| --- | --- |
| `iceCode` | 可选。去除首尾空白后为 1–50 个字符，按完整标准货号精确匹配，区分大小写。省略该字段时按页读取商品。 |
| `page` | 可选。1–2,147,483,647 的整数，默认 1，每页最多 50 款。MCP 传 JSON 数字。查单款商品时使用第 1 页。 |

`page` 和 `pageSize` 表示当前页和页大小，`total` 表示命中的商品总数，`products` 是本页商品。查不到货号时是成功结果，返回 `total: 0` 和 `products: []`。分页列表可用 `page × pageSize >= total` 判断到达最后一页。

| 字段 | 含义 |
| --- | --- |
| `itemId`、`iceCode`、`nameCn` | ICEOS 商品 ID、标准货号及中文品名。对接系统可用 `itemId` 保存对应关系。分页结果中的 `iceCode` 可能为 `null`。 |
| `domestic` | 国内实物库存。货值按 ICEOS 采用进货价估算，`fileDates` 为国内快照文件日期。 |
| `overseas` | 已授权海外仓的实物库存。货值按 ICEOS 采用进货价估算，`unit` 为可确认的库存单位，`unitConflict` 标明单位冲突，`observedAt` 为该商品最近的海外观测时间。 |
| `inTransit` | 已授权物流市场内、已关联到该商品的剩余在途量。货值按每条发货适用进货价估算后汇总，`observedAt` 为最近成功读取的物流快照时间。 |

以下示例展示完整授权时的结果。MCP 的 `structuredContent` 与 REST 返回同样的对象。

```json
{
  "page": 1,
  "pageSize": 50,
  "total": 1,
  "products": [
    {
      "itemId": "24150400-9763-40a6-9a11-2f9871b81246",
      "iceCode": "DEMO001",
      "nameCn": "示例商品",
      "domestic": {
        "quantity": 0,
        "status": "known",
        "valueCny": "0",
        "valueStatus": "known",
        "fileDates": ["2026-12-05"]
      },
      "overseas": {
        "quantity": 12,
        "status": "partial",
        "valueCny": "36",
        "valueStatus": "partial",
        "unit": "件",
        "unitConflict": false,
        "observedAt": "2026-12-07T01:00:00Z"
      },
      "inTransit": {
        "quantity": 5,
        "status": "known",
        "valueCny": "14.5",
        "valueStatus": "known",
        "observedAt": "2026-12-07T01:05:00Z"
      }
    }
  ]
}
```

### 数量和货值怎么展示

| 返回情况 | 展示方式 |
| --- | --- |
| 缺少整个来源字段 | 当前成员没有该来源的查看权限，隐藏该来源。 |
| 来源存在，但缺少 `valueCny` 和 `valueStatus` | 该来源只开放库存数量，隐藏货值。 |
| `status` 或 `valueStatus` 为 `known` | 展示对应数值，包括已确认的 0。 |
| 状态为 `partial` | 展示已知小计并标注「部分已知」。 |
| 状态为 `unknown` 或值为 `null` | 展示「待核」或「暂无数据」。 |

`quantity` 为数字或 `null`。授权后，`valueCny` 为人民币十进制字符串或 `null`，货值采用进货价口径且不含运费。客户端按原值展示；需要计算时按十进制金额解析。

## 5. 排错与调用记录

| 响应 | 处理方法 |
| --- | --- |
| REST 400，`invalid_query` | 检查参数名、货号长度、页码格式或重复参数。 |
| HTTP 401，`unauthorized` | 核对 Bearer 请求头和令牌。 |
| HTTP 403，`forbidden` | 请管理员核对专用成员是否启用，以及商品库和库存权限。 |
| MCP HTTP 403，`forbidden_origin` | 核对请求携带的 `Origin` 是否与 ICEOS 站点来源一致。 |
| HTTP 503，`service_unavailable` | 首次接入请管理员核对服务配置。已接通的服务可稍后重试。 |
| MCP 返回 JSON-RPC 错误或 `isError: true` | 按调用失败处理。即使 HTTP 是 200，也要读取工具结果的错误标记。 |

ICEOS 管理员可以从「接口管理」试查，并打开「查看本次调用记录」。在「操作记录 → 接口调用」可以按接口类型和调用结果筛选。对接排错时提供接口类型、货号、调用时间和错误码即可。

ICEOS 管理员可查阅部署参数和版本细节。 [REST 开通说明](./crm-product-inventory-api.md#iceos-端开通) · [MCP 技术说明](./iceos-inventory-mcp.md)
