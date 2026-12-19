# WorkLoom 视频AI剪辑系统 · 本仓专属规则

> 本文件只适用于 workloom-ai/WorkLoom-video-edit（复制自 WorkLoom-growth@7509809 的实验车道实例）。
> 开始实质性工作前，必须先完整阅读根级 `AGENTS.md` 与 `WORKLOOM_PRODUCT_CONTEXT.md`；
> 本文件只补充本仓的运行、验证与目录约定，**不替代、也不放宽**共享安全不变量与产品边界。

## 初次启动与人物档案

本地首次配置或启动时主动运行 `node scripts/tools/edit-character-start.mjs --status`。若状态为 new，自动使用随仓的 [edit-character](.agents/skills/edit-character/SKILL.md) 引导用户。可跳过，使用内置李大鹏继续体验。用户未指定建档时继续启动，不代选持久化偏好。已配置本地库、外置部署或已跳过时不反复询问。需要维护人设、定妆照或选角时随时使用该技能。

## 视频任务先读：本仓 AI 工作台调用指南

接到视频制作、返修或交付请求，先完整读取 [`docs/ai-video-workbench-guide.md`](docs/ai-video-workbench-guide.md)，
或调用 `node scripts/workloom-agent.mjs invoke growth.video.workbench.guide`；MCP 对应
`workloom_growth_video_workbench_guide`，参数 `{}`。返回的仓库身份必须是 `workloom-ai/WorkLoom-video-edit`，
产品 ID 必须是 `workloom-ai-video-edit`。新工作台按 [Agent 接入指南](docs/AGENT-CLIENTS.md) 克隆 GitHub 主干、安装依赖和启动隔离本机服务。
按指南冻结用户指定人、商品、平台、时长、账号调性、声音和特殊要求，再走正式系统前期、渲染、后期和交付核验。
指南是工作台纪律；Edit 的普通全链使用本仓正式后期入口，
普通全链默认保留原节目声音、不隐式 ASR/TTS；明确配音或换声才进入授权的新声音请求，不能静默替代。成功源片核验真实任务/来源/授权与当前字节后直接正式后期，历史品质失败保留，不因组件变化重新付费。

## Codex、Qoder 与其他 AI 工作台的对话调用

使用本仓产品入口 `node scripts/edit-agent.mjs`，或通过 `scripts/edit-agent-mcp.mjs` 注册的同名能力；
配置生成与安装见 `node scripts/tools/edit-agent-setup.mjs --help` 和 [Agent 接入指南](docs/AGENT-CLIENTS.md)。
通用 `workloom-agent` 入口继续保留。先读指南，再运行 `edit.agent.doctor` 与 `edit.video.workflow.plan`；
获得本次文字生成授权后 `start`，用返回的同一 `jobId` 持续 `status`。前期合格且实际媒体授权与预算具备时才 `continue`。
原始对话及明确的制作要求必须完整传入；用户只给总时长时，不得自行添加镜数、等长分段、固定切点或“客户已批准”说明。
镜头数量与逐镜时长由正式管线按内容和节奏规划，明确的用户硬约束才作为硬约束传入。
后台受理、前期归档、待审及响应未知都不表示交付；不得换幂等键或新任务重投以绕过未知状态。
接入工具复用原有 G7、G8、来源、预算与当前媒体质检，只有当前交付回读成立才报告完成。配置接通不扩大业务授权。

## 一、视频工位：内置角色资产（新接手最容易踩的一条）

**Edit 系统默认人物是 1 号李大鹏（Genius，`li-dapeng`）。本人已授权人设和定妆照用于任何主题的短片。**

- 新项目需要人物、用户未指定人选时读取 `bundles/ai-video/library/characters/registry.json#defaultModel`。先核对用户原话和结构化选角。指定了人物就按指定身份绑定，无法解析或信息冲突时停止。纯产品、纯风景和无人空镜不添人，旁白也不能单独作为出镜依据。
- 李大鹏的十四张科技 CEO 风定妆照保存在 `model-04-li-dapeng/portraits/v2/`，对应 w2 服装。陈卓为 2 号，林予安为 3 号，李英子为 4 号。目录前缀沿用历史编号，已绑定项目保留原 ID、路径和版本。
- 按已有授权复用档案，避免重复建档或询问。真人素材按供应商授权通道提交。方舟使用 `asset://<asset ID>`，HappyWan 参考图按[任务授权流程](docs/video-task-authorization.md)生成本次清单并核验角色、版本、出镜表、实际请求和预算。本人声音与对外发布另需授权。
- 读到这里的动作清单：先看 `docs/character-registry.md`（规则 + 常见问题），再看
  `bundles/ai-video/library/characters/README.md`（目录内说明）；改档案/加模特后跑
  `node scripts/verify-builtin-character-assets.mjs`。

> 这条声明由自检脚本守护：`node scripts/verify-builtin-character-assets.mjs` 校验默认模特可解析、
> 四角度定妆照齐备（>50KB），且声明在 README / `docs/character-registry.md` / `docs/capability-map.md` /
> `bundles/ai-video/library/characters/README.md` 四处同步——声明被删会直接红灯。
> （把它接进流水线需按协议 §3 人审后在 `.cnb.yml` 的 static-gate 加一行调用。）

## 二、本仓运行与验证约定（摘要，详情见 docs/capability-map.md）

- 首启：`pnpm setup` → `pnpm dev`（仅服务端，默认 8787）；PC / B 移动 / C 移动三端与桌面壳已移除，请用 [Agent 接入指南](docs/AGENT-CLIENTS.md) 调用 HTTP/tRPC 与 CLI。
- 能力自检：`pnpm agent:tour`；全量能力清单：`docs/capability-map.md`。
- 改能力面（脚本 / 包 / 技能 / 演示页）→ 必须 `pnpm capabilities` 重新生成人类版导览，再 `pnpm capabilities:check`。
- UI 改动必须用仓内 browser/computer-use 能力打开真实页面截图核对，不能只看 curl 与日志。
- 发布前 `pnpm release:gate` 全过（硬性门禁）；任务号与提交规范见 `docs/DEVELOPMENT-PROTOCOL.md`。

## 三、认证真人素材：先建档，再出镜（T-2026-0929-0007）

**客户给出的平台认证真人素材 ID（`asset://asset-…`）不等于"人物属性已知"。** 2026-09-29 真机事故：
镜头卡按上下文猜成"男性"，而认证素材本人是女性 → 模型跟文案、6 镜渲错人、全部被监制拒收，白烧算力。

硬规则（进出片链路前必读）：

1. 拿到 assetId 的**第一动作是问属性**（性别/年龄段/授权范围/有效期）并建主档
   `bundles/ai-video/library/real-person-assets/<assetId>/profile.json`；**不许"先渲一版看看"**。
2. 镜头卡（含代词）必须与主档一致；`g-real-person`（G-RP1）门在出片前逐镜核对，冲突即硬阻断。
3. 新生成多镜真人片先取得首个真实供应商任务结果和字节回执，再推进授权内其余新任务；不按身份/服装/画质品质比对拒绝成功片或自动重做。
4. 缺属性、缺授权、素材未登记 → fail-closed；禁止在文案里临时代替平台事实。

细则见 `docs/real-person-asset.md`。

## 四、成功原片与正式后期

已有成功任务的原片先核对来源、项目/镜号、作用域与当前 SHA256，再追加接受回执。旧提示词、当前属性库、定妆照到期、名义时长及旧品质失败不重新打开成功原片的前期审批。原片与旧日志只读，post-only/普通 resume/--no-resume 均不得因此重新付费。默认保留节目声音，不运行额外 LLM/ASR/TTS、品质抽帧或人工放行；实际缺件、权限/授权/支付/来源不符与请求加工失败继续明确失败。
