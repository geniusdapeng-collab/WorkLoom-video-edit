# 制片档案与运维闭环 · 运维手册

> 规格来源：《制片档案与运维闭环机制 · 实施规格书 v1.0（2026-09-26）》
> 落地任务卡：T-2026-0926-0001（档案骨架）、T-2026-0926-0002（渲染段纳管 + 恢复编排）、T-2026-0926-0003（监控闭环）
> 适用仓为 WorkLoom-video-edit。以下恢复与防重规则仅说明 Edit 本仓实现。

## 1. 一句话模型

**一部片子 = 一个自包含档案夹**（文件是本体），PostgreSQL 里的 `production_stage_runs` 是索引面，
`engineering_findings` 记录工程发现。获准的工作区成员可凭 `projectId` 查档案。接续执行还须绑定原工作单、当前运行编号与轮次。

```
<HR_WORK_DIR>/archive/<workspaceId>/<projectId>/
├── manifest.json                    档案清单/索引（schemaVersion + pipelineKind + 环节账本，唯一权威入口）
├── stages/<stageId>/
│   ├── attempt-<n>.input.json       第 n 次尝试的输入快照
│   ├── attempt-<n>.output.json      产物/产物指针（写成功才翻状态）
│   └── attempt-<n>.meta.json        失败现场（分类 + 堆栈）
├── logs/<stageId>.jsonl             结构化环节日志（{ts,stage,attempt,level,msg,...}）
├── events.jsonl                     档案事件流（append-only；不进 biz_events）
├── context-bundle.json              交接包（跨会话承接）
└── checkpoints/attempt-<n>-before/  开跑前的 Phase checkpoint 只读快照（vendor 会删除自己的 checkpoint）
```

## 2. 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `ARCHIVE_ENABLED` | `1` | 总开关；`0` = 完全回到接入前行为（回滚开关） |
| `ARCHIVE_AUTO_RESUME` | `0` | `1` = 启动时把超时 `running` 台账归位 `interrupted` 并留 finding（不自动拉起管线） |
| `ARCHIVE_STALE_RUNNING_MIN` | `10` | 启动扫描的"遗留"阈值（分钟） |
| `ARCHIVE_HEARTBEAT_STALE_MIN` | `30` | `archive-watch` 僵死判定阈值（分钟） |
| `ARCHIVE_WATCH_COST_CAP` | `50` | 单环节成本告警阈值（元） |
| `HR_WORK_DIR` | `.vm-work` | 工作目录；相对路径按仓库根解析（旧版按进程 cwd，`archiveWorkDir()` 自动兼容） |

## 3. 日常操作

### 3.1 看档案（服务端）

档案只读视图（需登录身份；返回 manifest + 交接包 + 台账 + 最近事件 + 关联 findings）：

```bash
pnpm exec trpc video.studio.archive '{ "projectId": "VID-1004" }'
```

### 3.2 看档案（离线 CLI，夜班/无服务端场景）

```bash
pnpm exec tsx --env-file=.env scripts/tools/archive-resume.mts list
pnpm exec tsx --env-file=.env scripts/tools/archive-resume.mts show --project VID-1004
pnpm exec tsx --env-file=.env scripts/tools/archive-resume.mts mark-interrupted --project VID-1004
pnpm exec tsx --env-file=.env scripts/tools/archive-resume.mts findings --status open
pnpm exec tsx --env-file=.env scripts/tools/archive-resume.mts receipt --finding EF-xxxx --task T-2026-0926-0004 --status fixing
```

### 3.3 恢复

```bash
pnpm exec trpc video.studio.resume '{ "projectId": "VID-1004" }'
```

仅传项目编号会检查断点。已有前期记录时，不会据此再启动一轮。带 `PREPRODUCTION_CHECKPOINT_REQUIRED` 的 `noaction` 会列出可核验的运行、轮次、已审门和首项问题。使用[原工作单命令](service-film.md#前期失败后如何使用原工作单)继续。

本机客户端先核对 `/health/product` 的产品身份和 `videoStudio` 内的 `preproductionCheckpoint=1`、`serviceFilm=1`、`deferRender=true`。通过已验证的连接查询 `video.studio.status` 与 `video.studio.archive`，仅沿同一工作区、同一项目的连续轮次追踪到最新运行。操作人、租户及工作区由服务端登录身份确定。

| 原工作单操作 | 写入路由与请求字段 | 受理回执 |
|---|---|---|
| `--continue --resume-preproduction` | POST `video.studio.continuePrompts`，绑定 `projectId`、`expectedRunId`、`expectedAttempt`。营销片和 `narrativeCheckpoint=1` 的叙事片还绑定 `expectedOutputSha256` | `kind=resumed`、`stage=preproduction`，`runId` 和 `attempt` 均与本轮相同，绑定摘要时还需匹配 `sourceOutputSha256` |
| `--continue --reconcile-preproduction` | POST `video.studio.reconcilePrompts`，仅用于已受理的同轮营销片结果，绑定项目、运行、轮次和原摘要 | `kind=reconciled`，核对 `success` 和新摘要，再查原工作单 |
| `--continue --restart-preproduction` | POST `video.studio.resume`，上述三个字段加 `restartPreproduction=true` | `kind=resumed`、`stage=preproduction`、`mode=restart`，新 `runId` 及原 `sourceRunId`、`sourceAttempt` |

原工作单先用 `--status` 读取 `checkpoint`。按[原单恢复说明](service-film.md#在原轮次定位失败步骤)区分退修、本地准备中断和待核对回执。叙事片 G2–G4 同轮续办（需服务 `videoStudio.narrativeEarlyCheckpoint=1`）只继承上一轮 output 的连续 passed gate proofs 与同尝试的 native snapshots；新的退修门仍须真实生成和独立审核。其独占登记与结果位于 `<HR_WORK_DIR>/workspaces/<workspaceId>/gates/<projectId>/attempt-<n>/narrative-continuation/<sourceOutputSha256>/`，不得改写旧目录。G4 已通过后的 phase3 本地失败会在此前写入带 `narrativeInterruption` 的失败输出（只允许明确本地校验码且派发 pending/unverified 为零），续办复核 G2–G4 的 gate proofs 与 native snapshots 后从 G4 之后继续；不会伪造通过门。叙事片同轮 G6 接续的服务端证据位于 `<HR_WORK_DIR>/workspaces/<workspaceId>/gates/<projectId>/attempt-<n>/g6-continuation/`。先写 `claim.json`，随后记录结果、失败或异常。目录本身也起防重作用。首次续办写入该目录。若 G6 再次明确退修，后续每次在其下的 `reviews/<sourceOutputSha256>/` 记录，原始镜头卡与旧裁决按摘要保留。营销片的同轮目录为 `g3-continuation/<sourceOutputSha256>/`，与原始尝试下的 `native/` 一起绑定各阶段产物。成功后以原失败输出摘要核对 `stages/preproduction/` 下保留的失败原件和回执，核对数据库、最新输出摘要及档案事件。任一处不一致都先对账。

`video.studio.resume` 的返回值如下。

| kind | 含义 | 下一步 |
|---|---|---|
| `resumed` | 已受理明确重开 | 用原工作单核对新运行的台账和归档。 |
| `noaction` | 未启动，可能需要断点证据、缺输入、已有生产记录或属于后续环节 | 查返回原因和原台账。渲染或交付按原轮询、入库与后期流程处理。 |
| `awaiting_approval` | 本项目有 pending 审批门 | 去审批中心裁决，不要重跑（重跑会多出一张待批单） |
| `busy` | 已有执行者持有运行租约 | 等它跑完；确认进程已死则用启动扫描或 `mark-interrupted` 归位 |

#### 营销片续办异常与核账

在同一轮的 `g3-continuation/<sourceOutputSha256>/` 中，先按原工作单核对 `claim.json` 所属的项目、运行、轮次、操作人、阶段、输入摘要与上一次失败。保留原件和独占登记。不要把账本、错误正文、客户选文或模型请求复制进工单或仓库。

| 已有证据 | 允许的操作 |
|---|---|
| 仅有登记，或有 `exception.json` 但没有 `result.json` | 核对服务进程、在途请求、原始回执与预占。普通补交要求已有结果。即使 `native/` 内有制作规格、剧本或镜头草稿，也不能据此补造结果或发起第二次续办。 |
| 已有 `result.json`，阶段提交未完成 | 使用原工作单的补交操作。服务核对另行登记的输入、来源、登记和结果摘要，复核各阶段证据，再提交已有结果。补交不运行创作或审核。 |
| 服务已提交新的失败输出 | 重新读取同一工作单与最新失败摘要，按服务核验的断点继续。旧受理回执不能再次使用。 |

**G4 通过后先签收，再开始制作。** 首次制作或同轮修订通过 G4 时，宿主将原生批准件写入 `native/G4-1.json`，用项目租约登记 `g4-approval.json` 的摘要和独立事件 `video.preproduction.marketing_g4_approved`。服务复核租户、工作区、项目、运行、轮次、来源、G1 至 G4 裁决与原件。G6 和 G7 接续读取原签收，禁止重复签发。已签收的材料缺件、被替换、与台账不符或存在重复事件时停止。

**G4 审核通过但签收未落盘。** 若宿主在 G4 已通过审核后，因本地归档脱敏边界错误而无法保存 `g4-approval.json`，原私有宿主可调用 [recordMarketingG4SignoffFailure](../apps/server/src/video/g3-resume-runner.ts)。该入口只核对同一续办登记、异常、原生 G4 批准件与 G4 原文，确认 G1–G3 仍连续通过后，登记一个 `LOCAL_PREPARATION_FAILED` 的本地失败输出并回到 G4 重新审核；不把已核对但未签收的 G4 当作批准，也不派发模型或复用旧批准。

**G6 送审前的中断。** 已核实调用正常完成，但本机在时长投影、选技法或提示词合同检查中失败时，服务保存失败输出索引和可用的原生分镜，保留 G4。G6 尚未派发仅说明该门未启动，前面的文字调用仍按原账本计算。服务必须先排除在途和未知结果。若存在正式退修决定，按退修决定处理。

**G3 分场前的资料结构异常。** 仅限同轮营销片从 G3 接续，已通过 G1、G2，且参考资料整理的两次响应都在本地因未定义的顶层键被拒绝。原私有宿主可调用 [recordMarketingDiscoveryFailure](../apps/server/src/video/g3-resume-runner.ts)。只凭异常名称、日志片段或缺少审核文件不能恢复。

1. 保持原工作单、正式批准的主题、租户、运行、轮次、阶段、操作人和上一失败摘要。先查网关与在途任务。按原字节计算登记、异常、任务账本、阶段日志的摘要，另核对原生快照清单摘要。
2. 使用 `commit=false` 预演。[核账逻辑](../apps/server/src/video/g3-discovery-recovery.ts)要求原始账本逐笔预占与结算成对、时序一致，逐条对应本轮受众、场景、风险和参考资料调用及本地结构纠正。缺项、并行或未结清请求、未知结果、额外送审和目录漂移都会阻断。输入材料中的示例不作为批准件。
3. 核对 `settlements`、`previousGates`、`next` 和新旧摘要后，原宿主用同一组证据明确指定 `commit=true`。提交时重验档案并独占登记 `LOCAL_PREPARATION_FAILED`。保留原异常、已审事实和主题，明确 G3 尚未送审。回读新失败摘要，沿原单从 G3 准备后再独立审核。此操作不派发模型，不新增或替换审核决定，不改变费用与授权。若已有结果或提交中断，先核对独立登记并按已有结果补交。

**G6 融合有两类异常可以在核账后登记为失败。** 仅限已停止的营销片续办在融合阶段中断且尚无正式 G6 结果。余额不足的兼容入口限 G4 续办。已签收的同轮 G6 准备中断还可核对融合异常。由原私有宿主调用[核账函数](../apps/server/src/video/g3-resume-runner.ts)，普通客户端没有这项写入能力。

先核对同一阶段的工作单、登记、异常、操作人、时间顺序、G4 原文和原生快照清单。应有制作规格、G4 本机记录、剧本和制作蓝图，且没有已登记结果、完成的制作包、G6 送审包、审核、终审及渲染资格产物。再按实际异常核对下列证据。

| 情况 | 宿主核账条件 | 提交的失败类别 |
|---|---|---|
| 余额不足，供应商明确拒绝 | `recordMarketingProviderRefusal` 核对原任务的预占、冻结和保留费用决定。请求和发送内容摘要须与原记录相符。供应商拒绝记录须包含 HTTP 402 和 `insufficient_balance_error`。保留原请求的费用上界，不释放预占。 | `PRODUCTION_PROVIDER_REFUSED` |
| 提示词融合时本地拦截降级镜头或无效技能选择 | `recordMarketingFusionFailure` 核对原任务账本和 `logs/preproduction.jsonl` 摘要。登记到异常之间须有唯一一条符合该轮次和异常类型的诊断。降级镜头须核对预期与实际镜号，选技法失败须核对未知、重复或缺依据的本地校验记录。登记起的文字请求须逐笔按顺序配对预占和结算，金额不超预占，且在异常前结算完毕。回读 `settlements` 核对笔数。 | `PRODUCTION_FUSION_INVALID` |

1. **先核验再登记。** `commit=false` 仅核验。核对返回的来源摘要、拟提交输出摘要及下一阶段。正式登记会复读证据，绑定结果摘要，追加一致的 `result.json` 和 `failure.json`，按上述类别提交失败。保留原异常，不重发原请求。回读新输出摘要、通过记录和下一步。若提交中断，先查已有结果与独立登记，禁止删除占用记录。
2. **区分已有签收与旧稿。** 核账后仍须按原单申请续办。签收与原件一致且已核账的融合中断从 G6 准备接续。只有本机快照的旧稿仍须逐字重建制作规格并独立重审 G4，拒绝时走 G4 退修。不得给历史快照倒补签收。
3. **核对剧本及草稿。** 核验 G4 后，[剧本恢复逻辑](../packages/video-studio/src/marketing-g3-resume.ts)复核原生剧本、蓝图、选角、校验结果和适配报告。明确无人且角色表与场景出镜名单均为空时，原生校验可保留唯一失败项 `has_protagonist`，总分须至少 60，其他检查、修复计划及无警告的适配报告仍须可验证。保留原报告。不能沿用的剧本交回正常创作流程。按每镜实际输入核验新版草稿。旧版仍要求上一批输入完整匹配。缺件、摘要冲突或审核期间资料变化则中止。

网络超时、回执未知及缺少核账证据的异常仍待对账。原任务的限额、用量和后续审批继续生效。提示词草稿及退修稿的适用条件见[营销镜头恢复说明](marketing-review-context.md#营销片逐镜草稿与退修稿)。

#### 实名营销片的接续条件

本入口仅接续已授权单人出镜的 HappyWan 营销片。服务从原工作单和当前有效授权读取材料。原请求须使用完整提示词合同、延迟渲染和监制审核，不能附带冻结分段合同。

先核对原租户、工作区、项目、运行、轮次和最新失败输出摘要，按原任务账本核对已结算、预占、未决费用和剩余额度。接续可能产生新的文字费用。只有已通过、未降级且能复读原件与回执的连续前序审核可以保留。

| 同轮停止位置 | 可保留的审核 | 服务核对的材料 |
|---|---|---|
| G2 主题创意 | G1 | 原始需求、商品事实及来源正文 |
| G3 需求与场景 | G1、G2 | 上述材料和已通过的主题 |
| G4 制作规格 | G1、G2、G3 | 上述材料和本轮需求、分场、G3 原生批准记录 |
| G4 已独立签收，G6 送审前中断 | G1 至 G4 | 原签收、剧本、制作蓝图和已核实的调用记录，或按上节核账的融合异常。尚无完整制作包及 G6 送审记录 |
| G6 提示词正式退回 | G1 至 G4 | 同轮制作原件、送审前后镜头包、退回决定、每镜合同、语义审核及调用回执。核对人物与商品绑定后再修订、再审 |
| G7 终审明确不通过 | G1 至 G4 及已通过的 G6 | 原 G6 已审包、逐镜合同、同一商品版本与当前人物副本。只复核 G7，不重新生成或再送 G6 |

**G2 至 G4 的停止凭据。** 这三种起点都不得已有 G4 通过记录或 G5 验收。明确退修时，核对 `GATE_REJECTED`、当前步骤的退回决定、送审原件和模型调用回执。若为本地准备失败，则须在原档案同时核对 `LOCAL_PREPARATION_FAILED` 和同一步骤的 `insightInterruption.dispatchOutcome=not-dispatched`。缺文件、超时、错误文字或只有一份本机草稿均不足以证明未送审。结果不明时先对账。接续后，停止的步骤和其后各步仍须照常审核。G4 通过后须独立签收。

**分场退修与声音。** 营销片从 G3 正式退修接续时，客户指定原句、时间、禁声要求及已审主题仍然有效。若退回涉及编导自拟台词或时点，可以在场内提出等义短句和新的发声时段，按实际动作检查开口前和收声后的余量。主创将提案写入分场，须经本轮 G3 独立裁决。风险与参考岗位按本次校验后的分场核对切点、动作和声音。发现冲突须写入风险，不能改写审批记录或删掉客户要求。G3 通过后再从 G4 或后续环节接续，须保留已审分场及其原句和时间窗。

**人物与交接。** [服务核验](../apps/server/src/video/marketing-portrait-resume.ts)复读原任务授权、项目绑定、原话和有序选图清单。原始图片、人物档案、服装及版本必须相符。原项目绑定缺失时停止，不能补办或事后补写授权字段。以通过并签收的 G4 出镜计划为准，G6、G7 逐镜复核图片、顺序和出镜关系。工作器在本次制作成功后另行核验当前项目副本并记录 G5 的 `archive-reuse-acceptance`。[交接核验](../apps/server/src/video/marketing-portrait-handoff.ts)复查角色、镜头卡、提示词包和当前文件。

**G6 和 G7 的正式退回。** 必须有同轮明确的 `GATE_REJECTED`。按原顺序核对分场、出镜与画外、当前授权角度、复制件、商品版本和镜头时长。历史语义结果须有已完成且可计量的调用凭据或经过验证的复用依据。G6 退回的旧稿只能作为再次审核的输入，新决定必须指向上一决定。G7 只用上次已通过的 G6 包，不增删镜头或改稿。多次终审均核对原 G6，通过后还要独立完成 G5、事实审核和交接。接续不保证通过。

已有 G5、使用无人片的 G5 免验记录、结果不明、文件缺失、逐镜合同矛盾或授权失效时停止。保留现场，核对最新失败输出和原账本。不得删除原决定、切换人物或商品、退回早期断点重发。

#### 无人营销片终审后的报告异常

旧版报告生成器读取序列化剧本的标题时可能中断。此时工作单仍可能显示前期失败。只查[原工作单](service-film.md#在原轮次定位失败步骤)。若返回 `action=reconcile`，先补交原结果并重新查状态。补交保留失败记录。随后若显示 `cause=report` 和 `action=verify-on-service`，用同一工作单申请接续。

[异常识别](../packages/video-studio/src/marketing-report-interruption.ts)仅匹配同轮营销续办中唯一的 `_generateFinalReport` 读取 `title` 异常。要求服务已独立登记结果摘要，能复核原登记、完整审核链、模型回执与批准报告原文。G5 须为无人无商品定妆任务，G6 已通过，G7 已批准且资格有效，尚未形成正式交接。仅有错误文字、缓存文件或本地状态提示不能触发接续。

服务保留原 G7 的历史记录，复读 G6 的逐镜合同和完整镜头包，重新执行确定性的 G7 核验，再按原流程审核营销事实、归档和交接。这里不重新生成镜头或派发 G6。后续事实审核可能产生费用，G8 仍需核对本次请求、授权和预算。

### 3.4 巡检（建议每 15 分钟）

```bash
pnpm exec tsx --env-file=.env scripts/tools/archive-watch.mts --workspace ws-geo
```

可选：`--dry-run`（只看不落库）、`--issue`（有 `CNB_TOKEN` 时自动建任务卡）、`--json`。
检测六类：① 僵死（running 无心跳）② 失败聚类（24h 同 stage×errorClass 跨 ≥3 项目）③ 成本异常
④ interrupted 遗留 ⑤ 台账/档案漂移 ⑥ 恢复未生效（重启后全量重跑）。

## 4. 工程发现闭环

```
archive-watch 巡检 → engineering_findings（按 dedupe_key 幂等，occurrences 累加）
  → findings-issue.md +（可选）CNB 任务卡 [T-YYYY-MMDD-9xxx]
  → 修复 PR → receipt --task T-… --fix <PR> --status fixed
  → 有价值沉淀 docs/badcases/ → --status distilled --distilled-to <path>
```

状态机：`open → triaged → fixing → fixed → distilled`（另有 `wontfix`）。

## 5. 已知限制（不要误判）

1. **Phase 级零重跑在真实模型下不成立**：vendor 用 blueprint 指纹校验 checkpoint，真实 LLM 每次生成的
   scenes 不同，指纹不匹配即删除 checkpoint 并全量重跑（实测 `VID-1004` attempt=3 与全量轮耗时持平、
   `resumed=false`）。根因修复见任务卡 #160（T-2026-0926-0004）；可结合开跑前快照和巡检规则⑥核对。营销片的单镜草稿另按本轮制作输入和模型回执验证，不能单凭 Phase 状态推算节省了几次调用。
2. **接续审核和重新创作可能收费**。沿用原任务账本与限额，不自动授予额外费用或渲染权限。启动扫描只归位遗留运行。
3. **只覆盖制片类管线**：`narrative-film` / `marketing-film`；`account-ops` / `ads-creative-factory` /
   `settlement-recon` 不在本机制范围。
4. **台账 attempt 不等于业务重试次数**：`renderSubmit` 的 `skipped`（幂等命中）不开新 attempt，只在档案事件流留痕。

## 6. 排障速查

| 现象 | 先看 | 期望/处置 |
|---|---|---|
| 档案夹没有产物 | `show --project <id>` | 有 `attempt-N.input.json` 无 output = 该环节没跑完/失败；看 `meta.json` 与 `logs/<stage>.jsonl` |
| 巡检报"台账/档案漂移" | `echo $HR_WORK_DIR` | server 与 CLI 必须解析出同一路径（`archiveWorkDir()` 已统一；跨机巡检要给绝对路径） |
| 巡检报"恢复未生效" | 产物里的 `resumed` 与 `preCheckpointSnapshot.resumed` | 前者可表示同轮接续，后者记录原生阶段恢复。另核对各镜输入摘要、回执和计费记录，见限制 1 |
| 启动扫描没动 running 行 | `ARCHIVE_AUTO_RESUME` / `ARCHIVE_STALE_RUNNING_MIN` | 默认 0 不扫描；阈值默认 10 分钟 |
| `resume` 返回 busy | 是否有执行者持锁 | 先查心跳、原始回执和任务状态。确认进程已退出后再处理孤立记录，勿自动重投。 |
| 渲染 job 停在 submitted/rendering | `video.render.poll` | 轮询是 PG 驱动、重启安全；确认 server 在跑且供应商密钥就绪 |
