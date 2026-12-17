# Edit 任务级付费授权

已获所有者授权的影片可一次生成任务配置。服务在每个镜头提交时自动核对授权，在同一事务中记录系统决定和消费时间，无需再等逐镜点选。未配置或项目不匹配的工作区仍走原逐镜审批。只适用于 Edit 的服务端生产入口。外发、充值、提额、其他产品和其他账号没有获得授权。

## 操作者流程

1. 保留实际授权依据。先扣除同一制作任务的其他使用、在途和未核实费用，确定可用渲染上限。服务端既有项目、日、月和套餐上限继续独立执行。任务配置中的金额单位为人民币分，不能把总制作费再次全部分配给渲染。
2. 从同一正式项目获取当前 `video.production.shots` 回执，支持直接对象或 `result` 包装。核对 G6、G7、需求、镜头、源稿、报价和账户。指定受信任的作用域 JSON 文件，必填字段为 `tenantId`、`workspaceId`、`memberNo`、`projectId`、`modelId`、`capFen`、`expiresAt`。成员须为当前有效所有者，且为本次资格签发请求人。时间使用 UTC 的 ISO 格式，剩余有效期至多 24 小时。一个配置只覆盖一个项目，最多 256 镜。原渲染工具仍按每批最多 100 镜执行。
3. 北京 HappyWan 标准版须额外写出 `aspectRatio`、`resolution`、`generateAudio`。当前入口支持标准文生视频、经授权的单人多图参考和场景参考视频，均为 480p、MP4。服务准备进程使用相同业务空间及正式编译器计算各镜供应商请求摘要。若已按具体请求批准，必须在作用域文件中提供 `payloads` 按顺序逐镜绑定原有的 `shotId` 和 `payloadHash`。其他模型须提供固定载荷摘要，依旧受对应供应商、资格和报价限制。更改模型或规格需重新核对需求与实际权限。
4. 在受信任的服务启动环境生成配置。以下变量指向本任务的只读回执、作用域和授权依据。不要输出环境配置，不把配置写进仓库。工具不联网、不发单，授权依据的真实性由服务操作者负责，摘要用于审计关联，不能代替身份验证。

```sh
set -eu
set +x
grant="$(node --import tsx scripts/tools/render-task-grant.mts \
  --source "$PRODUCTION_SHOTS" --scope "$RENDER_SCOPE" --decision "$OWNER_AUTHORITY")"
export WORKLOOM_RENDER_TASK_AUTHORIZATION="${grant:?}"
unset grant
export PROMPT_CONTRACT_V2=enforce PIPELINE_SYSTEM_AUTO_APPROVAL=enforce
```

5. 按既有方式启动服务，保持原数据库、归档、签名配置、账户和账本。用原生 `render-project.mts` 提交本批，显式给出 `--max-estimated-cny` 和新的 `--summary-out`。不得向 RPC 提交任务配置或同时传人工单。用 `video.production.g8Status`、`video.gen.jobs` 回读原单。提交结果不明时只查同一幂等键与供应商回执，不换键或重复提交。渲染已受理但下载失败时只处理入库。
6. 任务结束移除服务进程中的配置。撤销时停发新请求，核查在途任务与账本，清除该变量后重新启动。保留原记录。已发出的付费请求不会因配置清除而取消。无需关闭提示词合同或系统策略。

## 单人定妆照随任务授权

这条路径适用于通用叙事或营销片中一位实名内置角色的 HappyWan 参考图。营销片仍先通过本次商品事实、需求、分镜和提示词审批，肖像清单不替代商品证据。项目可以点名，也可以采用[系统默认人物](character-registry.md)李大鹏（Genius，`li-dapeng`）。本人已授权人设和定妆照用于任何主题的短片。仍须按本次任务核对本人声明、有效期、平台准入和预算。使用本人声音和对外发布另需授权。不能套用其他项目的清单、使用演示授权或代填虚假声明。

1. 在仓外个人独占的目录准备一份普通 JSON 文件，目录权限 0700，文件权限 0600。严格填写九个字段。用 `tenantId`、`workspaceId`、`taskId` 标识本次范围。即使用户未点名，授权文件也必须写明 `characterId` 和生效的 `version`，当前默认人物对应 `li-dapeng` 和整数 `2`。`ownerStatement` 保存真实授权依据，`rawIntent` 与实际输入逐字一致，`modelId` 为 `happywan`，`purpose` 为 `video-reference-only`。不要把凭据或私有联系方式放进声明。
2. 用下面的离线命令生成只属于本次任务的文件。两个路径变量均为真实绝对路径。输出只给出写进 Brief 的角色和摘要，不生成图片，不取得新权限，已存在的文件不会覆盖。

```sh
node --import tsx scripts/tools/happywan-portrait-manifest.mts \
  --decision "$PORTRAIT_DECISION" --out "$PORTRAIT_MANIFEST"
```

3. 真人参考必须在 Brief 中提供返回的 `constraints.portraitReuseSha256`。用户点名时将返回的角色 ID 写入 `character`。用户未点名时可省略 `character`，保留原话，由服务按原始需求和 `registry.json#defaultModel` 解析，再与本次清单核对。全片无人时跳过真人清单流程，设置 `character=none`，不得携带清单摘要。

   受信服务设置 `HR_PORTRAIT_ENABLED=1`、`HR_DEFER_RENDER=1`、`HR_PORTRAIT_REUSE_MANIFEST` 指向输出文件，`HR_REAL_PORTRAIT_MANIFEST_SHA256` 使用返回的摘要，`HR_REAL_PORTRAIT_TASK_ID` 使用同一 taskId。服务按工作区和首次项目独占绑定。只复用已核实的真人原图，不能切换到出图模型。原任务续办保留清单与项目绑定。
4. 核对 G5 项目副本和 G6 逐镜出镜表。实名角色在当前版本用 `happyWanAngles` 选择 4–50 张 JPEG。前四张依次为 front、threeQuarter、closeup、side，缺省只选这四张。其余按档案声明顺序传入，同一人、同一版本、同一服装，不自动补图。当前李大鹏 v2 每次出镜绑定十张，避免传入带特定道具或姿势的其他四张。Edit 另有单图 25 MiB 和生产资格请求 24,000,000 字节限制。逐张核对 `video.production.shots` 的 `happyWanReferenceImages` 长度、字节数和 SHA-256。明确空镜的 `fields.portraits` 是 `NONE`，不得携带人物图。场景图按下节另行核实。漏图、重复、重排、改图、角色版本变化或关联不明均停止，回到对应源记录排查。
5. G7 后在同一服务环境签发任务配置，沿用 `HR_WORK_DIR`、授权清单和业务空间。签发、正式编译和提交分别核对每镜请求。实际发送的 `input.media` 按本次选图清单逐项包含 `type=reference_image`、`url=data:image/jpeg;base64,…` 的条目，`parameters.reference_task_type=reference`。调用方不得自行拼 URL、传文件路径或补首帧。核对[北京 HappyWan API 文档](https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference)。审核只展示摘要，完整请求和图片限定在本地受控服务路径。成功后回查镜头与供应商任务、原片、用量，逐镜检查人物连续性。字节匹配不能代替成片检查。

## 场景参考图随任务授权

1. 先按[场景档案](scene-archive.md)建立项目私有库存。在专用服务进程启用 `PROMPT_CONTRACT_V2=enforce`。新项目用 `HR_SCENE_ARCHIVE_INBOX`，已知作用域与镜号可用锁定的清单路径和摘要。服务、授权工具及恢复进程沿用同一档案。旧版项目不设这些变量。
2. 核对 `video.production.shots` 的 `sceneArchiveSha256`。每镜选图后，`sceneReference` 保存空间、状态、视图、用途绑定摘要和 JPEG 摘要。只有一张场景图，永远在 `happyWanReferenceImages` 最后。人物图上限随之变为 49，总数上限仍为 50。空镜可以只用场景图。原有预算、帧率、时长、输入大小和审核限制继续生效。
3. 按上文生成配置。服务用原始图、许可、裁切图、G6/G7 摘要和真实请求复核。参考图只能由服务读取。图片、备注、图序或用途变化时重新走本任务的前期核验。对已受理或结果不明的订单只核查原回执。
4. 在受控记录里将 `render.submit` 的任务号、请求摘要、`request.sceneReference` 和最后一张参考图摘要对齐。模拟执行、审核通过、本地预检和供应商受理分别记录。画面是否符合指定环境要另看实际成片。

## 验证和恢复

- `videoPolicy.paidRenderAuthorization=task_scoped_or_individual` 仅表示存在配置。原 `paidRenderRequiresHuman=true` 表示付费始终要有人的授权依据。是否命中自动流程由实际逐镜验证决定。
- `g8-task.ts` 校验作用域、当前稿源、逐镜秒数、提示词和完整供应商请求摘要、整分报价和全片金额。越额、重号、超期、错人、混入逐镜单或无法解析均拒绝。不会降级为自动放宽参数。更换项目上已有消费的任务配置也会阻断。
- `g8-approval.ts` 锁定租户、工作区和项目，复核当前资格和成员状态。系统写入 `render.submit.approval.task` 事件与 `approvals` 一次性记录。沿用原权限层级，`decided_by=system:model-router`，`snapshot.via=task-authorization`，不写人工手势。原生资格、完整绑定、并发预算预占、系统围栏和供应商账本仍是必经步骤。已核销后遇到故障需查验账本，不能通过换授权重复发单。
- 如已通过 HappyWan 内容审核但原人工单自然过期，可在**同一项目没有该镜派发、没有拒绝决定**的条件下使用独立恢复选项。默认关闭。服务端 `WORKLOOM_RENDER_REUSE_REVIEW_PROJECT` 必须精确限定项目，`WORKLOOM_RENDER_REVIEW_PINS_JSON` 为受信清单。逐项核对到期前保存的 `shotId`、`qualificationId`、`approvalId`、`requestHash`、`payloadHash`，另核对 `qualificationSha256`（UTC 下整行 JSONB 文本摘要）、`reviewSha256`（原评审文件）、`qualificationEventHash`、`approvalEventHash`（原事件）。不得从未验证的请求或任意历史通过行自动选取。
- `production-review-reuse.ts` 重建原资格对应的完整请求和评审视图，检查原生监制收据、签发与审批请求事件、未消费状态、逐字节内容一致及后续记录。仅容许明确识别的单次预算网关未核实传输错误，保留冻结金额。任一条件不满足时停止，不发起新的付费重审。通过时另签新资格，另行核销当前授权。旧票与旧签名不会再获得效力。该路径依赖受信任的原始凭据和审计存储，不能用作丢失原始证据后的恢复手段。

## 验证入口

见 `apps/server/src/video/g8-task.test.ts`、`g8-approval.test.ts`、`production-review-reuse.test.ts`、`production-router.test.ts` 和 `packages/pipeline-control/src/test/feature-flags.test.ts`。核验时应分别检查禁用策略、并发消费、金额变更、过期、错误角色、错误载荷、费用预占、未知回执和人工模式兼容。
