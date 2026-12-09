# 通过 MCP 查询 ICEOS 商品库存与货值

支持 Streamable HTTP 的 MCP 客户端可以调用 `get_product_inventory`，查询每个商品的国内实物库存、海外实物库存、剩余在途量和各自的人民币货值。连接地址为 `https://<ICEOS 域名>/api/integrations/mcp`，支持 `2026-07-28` 无会话协议和采用 `initialize` 的 `2025-11-25` 客户端。[MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

## 连接与权限

ICEOS 使用与 CRM REST 接口相同的专用成员和令牌。管理员在 ICEOS Web 服务上配置 `ICEOS_CRM_PROFILE_ID` 和 `ICEOS_CRM_API_TOKEN`，为该成员开通商品库查看，并按需授予库存、货值、海外仓和物流市场范围。已经开通 REST 接口的实例可复用现有配置。[专用成员与 Web 服务配置](./crm-product-inventory-api.md#iceos-端开通)

客户端每次 HTTP 请求都要发送 `Authorization: Bearer <token>`。ICEOS 每次按专用成员当前权限授权，持有该令牌的客户端共享相同的数据范围。如果 CRM 里的 AI 助手需要按销售人员限制可见范围，由 CRM 后端落实相应权限。只支持交互式 OAuth 登录的客户端需要另行接入 OAuth 授权流程。

服务端客户端通常省略 `Origin` 请求头。若请求携带 `Origin`，其值须与 ICEOS 的 `P0_02_BETTER_AUTH_URL` 所配置的站点来源一致。

### Codex 配置示例

将令牌作为环境变量 `ICEOS_CRM_API_TOKEN` 提供给运行 Codex 的进程。在用户配置 `~/.codex/config.toml` 中加入以下内容，将示例域名替换为实际站点。配置文件只保存环境变量名。[Codex 官方 MCP 配置](https://developers.openai.com/codex/mcp/)

```toml
[mcp_servers.iceos_inventory]
url = "https://iceos.example.com/api/integrations/mcp"
bearer_token_env_var = "ICEOS_CRM_API_TOKEN"
```

重新启动 Codex，在会话中输入 `/mcp` 查看连接。可直接问：“请用 ICEOS 查询货号 WM0043，分别列出国内、海外和在途的数量、货值及数据日期。”

## CRM 开发者调用

1. 使用 MCP 客户端 SDK 连接该地址，选择 Streamable HTTP，并配置 Bearer 请求头。
2. 连接后调用 `tools/list`，在返回的工具中找到 `get_product_inventory` 及其参数说明。
3. 调用 `tools/call`。以下是该方法的 `params` 示例。省略 `iceCode` 可按页读取完整目录，`page` 从 1 开始，默认第 1 页，每页 50 个商品。[MCP 工具调用规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

```json
{
  "name": "get_product_inventory",
  "arguments": { "iceCode": "WM0043" }
}
```

成功结果的 `structuredContent` 与 REST JSON 一致，包含 `page`、`pageSize`、`total` 和 `products`。仅支持文本内容的客户端可解析 `content` 中的 JSON 文本。完整货号区分大小写，查不到时 `products` 为空。商品的 `domestic`、`overseas`、`inTransit` 三个字段及各自的金额均按权限返回。`partial` 表示仅有部分数据，显示其已知小计。数量或金额为 `null` 时显示“待核”或“暂无数据”。[字段、估值和来源时间说明](./crm-product-inventory-api.md#crm-页面怎么展示)

HTTP 401 表示令牌缺失或无效。HTTP 403 表示成员权限不足或请求来源不符。HTTP 503 时请核对 Web 服务配置或稍后重试。工具返回 `isError: true` 时应按调用失败处理。
