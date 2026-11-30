# 发布与部署任务

正式部署平台已定为 **Mac mini + Cloudflare + NAS**（2026-11-09 用户确认目标），但**尚未在 Mac 实机验证或切换**。
现役仍为本机 Windows 实例（Web 3011 / PostgreSQL 59345），是唯一写入方。

准备文档与入口：

- [部署准备：Mac mini + Cloudflare + NAS](../deploy/mac-mini-cloudflare-nas-v1.md)
- [备份与恢复入口](../deploy/backup-restore.md)
- [旧平台退役记录](platform-retirement-20261108.md)

| Task ID | 任务 | 依赖 | 状态 |
|---|---|---|---|
| DEP-1 | 明确上线用户、访问地区与使用规模 | 核心 MVP 可用 | 待确认（准备包未覆盖） |
| DEP-2 | 比较候选平台条款、免费额度与兼容性 | DEP-1 | DONE（2026-11-09 定为 Mac mini + Cloudflare + NAS） |
| DEP-3 | 选择正式平台并形成部署方案 | DEP-2 | IN PROGRESS（准备文档已出，Mac 实机未验证） |
| DEP-4 | 环境变量、Auth 回调与部署配置 | DEP-3 | BLOCKED（需 Mac 实机 + 用户授权） |
| DEP-5 | 上线验收与回滚验证 | DEP-4 | BLOCKED（需 Mac 实机 + 用户授权） |

未经用户确认，不切换环境、不改现役写入方、不开通付费套餐或自动超额计费。
