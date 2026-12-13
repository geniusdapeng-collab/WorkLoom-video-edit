# Edit 成片封面修复记录 · T-2026-1214-0001

本目录冻结[本机修复台账](ledger.json)和[证据索引](evidence-index.json)。修复者 `repair14` 在干净提交上运行了 5 条命令，50 个测试通过，失败、取消、跳过和待办均为 0。三张 P1 卡均为 `fixed`。本次门禁按预期拦截了缺少独立验收基线及三张卡尚未独立复验的状态。

| 项目 | 记录 |
|---|---|
| 审计提交 | `a72b184ea0fe177d4b107284719a79434f9c8add` |
| 修复提交 | `fd636f37a428ffe92c752f7936ac22b718505ad2` |
| 环境 | 本机预览，离线模拟数据与本地媒体工具 |
| 原台账 SHA-256 | `e81dc6d200a0f98c0525c3dd4a228e237a8dd839666b9e5f9fb16946686d6128` |
| 仓内台账 SHA-256 | `0c5c0c24c4f000501b22ac2710d28f0effe04001dc259002f93705f16efc9336` |
| 证据索引 SHA-256 | `a32b4476af324cd8ea77a5a393e277e7c79f19c504272a78fce2e34b2f8e4a68` |

| 卡片 | 测试入口 | 通过数 |
|---|---|---:|
| MC-001 | [`scripts/tools/film-cover-burn.node-test.mts`](../../../scripts/tools/film-cover-burn.node-test.mts) | 7 |
| MC-002 | [`scripts/tools/film-cover-proof.node-test.mjs`](../../../scripts/tools/film-cover-proof.node-test.mjs) | 10 |
| MC-002 | [`scripts/post-quality-capabilities.test.mjs`](../../../scripts/post-quality-capabilities.test.mjs) | 3 |
| MC-003 | [`scripts/tools/lib/codex-video-film.test.mjs`](../../../scripts/tools/lib/codex-video-film.test.mjs) | 21 |
| MC-003 | [`scripts/ai-video-workbench-guide.test.mjs`](../../../scripts/ai-video-workbench-guide.test.mjs) | 9 |

- MC-001 检查 854×480 拼接、像素宽高比、片头与正文切点、透明叠层和音轨。
- MC-002 检查设计稿、知识库、烧录证明、交付清单和明确的免封面或单独封面请求。
- MC-003 按台账中的测试名称筛选条件检查 Agent 回读和固定指南，防止把缺少封面证明的母版误报为成片。

归档仅移除台账顶层的本机仓库路径字段。原台账与 5 份运行记录、10 个输出留在受控目录 `repair-fd636f37a428ffe92c752f7936ac22b718505ad2/`。按相对路径及摘要回读原件。索引与原件字节一致，原始输出含本机路径，未随归档提交。

独立验收需在包含修复及本目录的后代提交重新执行台账中的断言，核对原失效样本、[门禁与交接单](../../../scripts/delivery/README.md)。独立执行结果及其提交以该次验收回执为准。本记录不证明生产部署、付费生成、艺术质量或全产品验收通过。
