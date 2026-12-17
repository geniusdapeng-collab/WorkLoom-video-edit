# 营销复审中的背景资料与逐镜回执

本功能供维护营销项目的服务端人员使用。项目已有 G1 事实审核，后续审核需要核对背景出处、资料适用对象或图档范围时，可以附上同一轮的原文与本机档案索引。无需附加资料时，保持清单和摘要两个环境变量均未配置。部门、品牌、行业、画面人物和语言继续服从原始需求及已审材料。

例如，天文体验课程可引用同一来源连续的活动标题和季节说明。设备销售片可列出主商品和配套档案各自的研究覆盖。两者都不能凭关联资料推导课程的履约结果、设备性能、实拍身份或素材授权。

## 制作本机清单

选择文件、清单和任务资料置于已授权项目的私有目录，使用规范绝对路径。不要放进代码库。选择文件支持原文 `passages`、档案 `archives` 和可选的项目编导提案 `editorial`。原文和档案至少选一项。以下为结构示意，示例 ID 只用于说明字段。

```json
{
  "passages": [
    {
      "sourceId": "SRC-0123456789abcdef01234567",
      "quote": "夜空导览\n春季观测会介绍星座。"
    }
  ],
  "archives": ["telescope-class", "observing-kit"],
  "editorial": [
    {
      "purpose": "让观众知道活动中会介绍什么。",
      "treatment": "从观测设备的近景转向夜空，让观众跟着视线找星座。",
      "line": "春季观测时，我们会一起认识星座。",
      "sourceId": "SRC-0123456789abcdef01234567"
    }
  ]
}
```

- 原文从已审 G1 的 `facts.sources` 定位。按归档的 `textRef` 正文逐字选取，保留标题、相邻正文和必要限定。最多 8 段，每段最多 3000 个 UTF-16 码元，不允许重叠。重复原文在相应条目增加数字 `start`，从零开始。结束位置不包含在选区内。
- 最多 8 份商品或服务档案。首个 ID 必须与 G1 的 `requestedMetadata.brief.productId` 一致，后续为关联索引。记录之间的事实关系仍需独立来源支持。只选原文时可省略 `--research-root`。
- `editorial` 可省略，填写时为 1 至 8 条提案。每条必填 `purpose`（目的，1 至 500 个 UTF-16 码元）及 `treatment`（表达方式，1 至 900 个码元）。可选 `line`（候选文案，1 至 240 个码元）和 `sourceId`（必须对应本次选文）。文本不能仅为空白。该对象不接受其他字段。
- 在原有 `--selection` 文件中加入提案即可，无需增加命令参数。生成清单和服务复读使用同一份摘要。提案以独立 JSON 节提交，标明“仅为项目编导提案，待独立审核，不增加事实、授权和客户要求”。引用只用于定位，审核仍需逐项判断。省略提案时保留旧版清单和附件的原始格式。
- `G1_FILE` 为同轮 G1 原件，`ARCHIVE_ROOT` 为该项目含 `stages/preproduction` 的归档根目录，`PRODUCT_ROOT` 为可读商品库。目标父目录须已存在。命令拒绝覆盖。

```sh
node scripts/tools/marketing-review-context.mjs \
  --g1 "$G1_FILE" --archive-root "$ARCHIVE_ROOT" \
  --research-root "$PRODUCT_ROOT" --selection "$SELECTION" --output "$MANIFEST"
```

命令在本地生成 `workloom.marketing-context/v1` 清单，打印文件路径、SHA-256、原文数和档案数。清单绑定 G1 原字节、租户、工作区、项目、执行及轮次。每段记录来源、正文摘要、起止位置和选文摘要。档案绑定 `profile.json` 和实际存在的 `sources.json`、`research-import.json` 摘要。命令不会调用模型、变更 G1、提交订单或签发许可。

## 服务端核对

在本项目的隔离服务进程中设置 `WORKLOOM_G3_EVIDENCE_MANIFEST` 为清单路径，`WORKLOOM_G3_EVIDENCE_SHA256` 为命令返回的摘要。如选择档案，设置 `WORKLOOM_G3_RESEARCH_ROOT` 为同一个商品库。后续验证及渲染资格复读须能取得同一套原件与配置。不得把某个项目的清单注入其他项目的服务进程。

宿主在 [g3-regional-source.ts](../apps/server/src/video/g3-regional-source.ts) 重新校验清单、作用域和原件。选文要求来源已进入经核验的事实阶段，原始网页可按 UTF-8 还原出已归档正文。原文不能还原时拒绝该选文。档案逐图复读摘要、大小、索引、来源和覆盖状态。已登记缺口保留实际数量和缺口提示。索引只输出档案 ID、数目、摘要及限制。此处不判断图中主体，也不授予引用、外发、复刻或使用图片的权利。

## 逐镜审核和恢复

[marketing-authority.ts](../apps/server/src/video/marketing-authority.ts) 中 `finalizeMarketingFacts` 的第六参数接受宿主生成的完整背景文本。显式空字符串表示本轮复审无附件。省略参数保留旧调用的审核协议。宿主把原文及档案说明与 `sourceClaims` 和 `restrictions` 分列，禁止外部清单添加审核决定或授权字段。原始有效期和审核阈值继续生效。

- 逐镜记录保存于 `stages/preproduction/attempt-N.marketing-regional-reviews/`。先以输入摘要独占创建 `.review.json`，随后以输入摘要和裁决摘要追加 `.verdict.json`。文件损坏、缺件、结果不明或派发回执不齐时停止派发，按原调用对账。同轮已有任一协议的审核记录时不能切换协议重投。
- 输入包括完整镜头编号、提示词、字段、作用域、G1 摘要、事实、限制、背景和审核规则摘要。只有这些内容一致且原始裁决、原生调用及计量回执复读通过，才能复用。实质拒绝保留原诊断，同内容不再发送。事实包尚未完成时，只对经上游流程允许的修订稿审核。
- [producer-gate.ts](../packages/video-studio/src/producer-gate.ts) 的 `requireVerifiedReceipt` 使回执不完整的模型响应在解析、格式纠正和后续批次之前停止。响应回执完整的格式错误仍按原生上限处理。
- 当每个镜头均有完整通过凭据时，宿主独占生成事实包并再次验证。复读时按原 G1 的空 `outputReviews` 还原事实视图，逐项对照新回执。已有事实包只允许复读完全一致的结果。该功能不改变续办授权、生产限额或发布权限。

离线回归见 [背景与最终镜头测试](../apps/server/src/video/g3-regional-source.test.ts) 和 [监制测试](../packages/video-studio/src/producer-gate.test.ts)。测试采用虚构资料、文件完整性样本和模拟模型响应，不触发真实计费。
