# 视频正向链路质量审计：从退修续跑回到一次通过

任务 T-2026-1219-9001。样本：`VID-1008` 的 7 轮预生产、12 次同 attempt `continuePrompts`，以及 `VID-1002` 的 9 轮预生产。

## 观察到的失败画像

| 失败 | 典型原因 | 修复代价 |
|---|---|---|
| G2 主题稿的台词/声音口径冲突 | 同一份确认单同时写「同期声」与「普通合成音色」；引用身份说明 | 退回后下一轮才消失 |
| G3 需求清单内部矛盾 | 同一原句在「契约」和「建议」里有两个版本；建议中提出的替代行为被后文当成了客户要求；场次方向/动作、受众、封面时长互相对不上 | 12 次续跑仍在同一类问题上失败 |
| G4 制作规格退修 | 每场时间合计正确，但逐场动作 + 台词 + 停顿放不下；角色参考照数、字幕参数没有可执行数字 | 重新生成整份 PRD |
| RequirementDiscovery 结构失败 | `businessConstraints` 返回 5 条，schema 上限 4；返回额外字段 | 本次付费生成全部作废 |
| phase3 融合失败 | 长 JSON 引号/逗号损坏，某镜被标记 degraded；单镜格式/长度约束互相拉扯 | 只剩 checkpoint 或整轮重来 |
| 续办过早本地失败 | 复审 G3 前 schema 又失败；原兜底把新输出只保留 G2，旧续办目录被占 | 必须再有 retry-N 才能继续 |

结论：退修续跑解决「已经错了以后怎么继续」，不能替代质量预防。当前最大的浪费来自**门内容自己和自己打架**、**把审核建议当客户原话**、以及**让模型重复计算本来可以确定的字段**。

## 架构根因

1. **合同的单一真源不够硬。** 客户原句、总时长、角色、声音口径、参考图清单在多个自由文本字段（brief、theme、insight、PRD、review supplements）各自复述。任何一次复述都有机会改写，审核只能再花一次模型去发现矛盾。
2. **审核建议没有和“已批准字段”分层。** `suggestions` 里常包含替代台词、替代走位，续办将它们原文送进生成上下文；生成器把“建议”当“事实/客户原话”，产生新的互斥版本。这是长退修不收敛的主因。
3. **缺少便宜的前置确定性检查。** 可见字/秒、逐场时长闭合、引用原句逐字一致、条数上下限、JSON 语法与字段数都是规则能判的，却主要靠昂贵审核模型或最终解析发现。
4. **25 个字段里有重复职责与装饰性字段。** `constraint/baseline/bright_constraint/negative` 相互重叠；`character_constraint/consistency/portraits` 大多可由授权档案与运行时参数注入；服装、化妆、道具、节奏、转场更该由服装档案/意图时长/后期确定性派生，不该让每个镜头重复生成五段文字。
5. **阶段之间只有文本，没有可校验的差分。** 新一版 gate 内容没有“本次只允许改动哪些字段”的强制 diff；通过门的结果没有形成小而硬的结构化契约供后一门直接比对。
6. **长上下文、多轮的提示词预算没做成显式合同。** 输入里同时塞入完整 brief、角色合同、会话口径和 reviewer 引文；字数超限或 schema 超限只能靠重新生成。

## 优先行动（按投入产出排序）

### P0 先做：让第一版更像个合同，而不是散文

- **客户锁定字段台账**：从原始 brief 生成 immutable `lockedBrief`（原句、总时长、语言、画幅、角色 ID、参考图集合、声音口径）。每一步只能引用它，不得 rephrase；G2/G3/G4/PRD prompt 都把它放在固定、可校验的 block 中。
- **确定性前检先于模型评审**：
  - 每场秒数与总时长求和、可见字/秒预算、句间停顿预留；
  - 客户原句逐字只出现一次，且只以 brief 为准；
  - schema 数组长度（如 RiskAssessor 的业务约束 1–4）在提示词中写死，并在发送 reviewer 前校验；
  - 引用材料里的“建议”只能进入 issue-repair 模式，不得进入正向生成输入。
- **从“审稿评语”提取 delta，不重述全文**：继续时给生成器的应是 `[锁定的字段] + [仅问题字段] + [只准改这些字段的 diff]`。评审的 `suggestions` 原文不直传；只传规范化后的 issue 类别与允许修改的字段清单。
- **门槛前先 dry-run 一致性检查**：同一份内容里，如果「契约台词」与「建议台词」不同，应阻止送审并输出机器可读 issue，而不是等到 G3 reviewer。

### P0 本次已落地：20 字段合同

本次将 25 个标准字段砍为 20 个，并让 prompt 合同、vendor 字段规范、交付闸和测试一起口径一致：

- 删除：`costume`、`makeup`、`props`、`pacing`、`transition`。
- 重新编号：`action` 12→10，`portraits` 14→11，`dialogue` 15→12，`timeline` 16→13，`mood` 17→14，`audio` 20→15，`negative` 21→16，`consistency` 22→17，`bright_constraint` 23→18，`character_constraint` 24→19，`director_instruction` 25→20。
- V2 片头仍保留 5 个专属标题字段，因此片头为 20+5=25。

工程化建议（P1，按下列顺序落地）：
1. `constraint`：直接由本次 `aspectRatio/resolution/fps/format` 生成（现有 `normalizeConstraintSegment` 已有一半能力），不再让模型创作。
2. `portraits`：由本次授权清单/角色引用直接绑定，不让模型生成路径字符串。
3. `dialogue`：从已审 `script.dialogueBlocks` 注入，不让 LLM 在改写时改字。
4. `negative`、`bright_constraint`：固定安全模板 + 场景禁用词清单，仅追加场景特异项。
5. `character_constraint`、`consistency`：由角色合同/当前服装锚点推导。
6. `baseline`：平台画质模板；`mood` 可以从 G3 的 emotional beat 读入。

这些工程化字段不需要在每次 PromptFusion 调用里重新写一遍，可进一步降低 token 和漂移面。

### P1：把 25→20 后的“少生成”变成“少出错”

- 每条保留字段只允许一个主要职责，禁止在同字段里写进别的字段（如把道具写进动作，把转场写进时间轴）。
- 把最低字符数改成分字段的“必需槽位数”，不要让固定字数下限逼模型灌水。
- 在 `PromptFusion` 合并前对每镜执行一个确定性的 `field-contract` 校验（字段齐全、无禁用附加键、台词不变、字数守恒）；失败只对失败镜重试，不能默默 degraded 出片。
- 每镜只保留一份主事实源（timeline/action/dialogue 对齐），由同一个预算器生成。

### P1：用会话级缓存与固定输入哈希避免重复付费

- 在同一 brief / 同一 source 的尝试间，复用已经通过审核的 G2/G3 原文（同 attempt 续办已经做到门的复用，但生成输入还没绑定成内容级哈希）。
- 评审调用与生成调用分开预算；门被拒时，一个明确的“diff-only”预算，而不是继续发整份文档。
- 让每次重试最多改变少量字段；元数据里记录 changed-fields hash，审核者只看被改字段和依赖它的事实。

### P2：流程与可观测性

- 建立 `forward_quality` 指标：首次通过率、各门退修原因分类、每轮 prompt token、续办次数；把“首次通过”作为主 KPI，续办次数只当保护网。
- 把“建议中引用了新台词”列为 reviewer 输出必须拒收的格式错误，防止下一步把它当客户原话。
- 在 G4 前加入“矛盾扫描”回归集：同词异句、scene 动作方向、cover 时长、参考图数量、schema 溢出等各有一个 deterministic fixture。
- 每次 gate 成功后保存 `locked-fields` 摘要；后续 reviewer 若改变已批准字段，需要带上 supersedes 说明，否则直接判 stale。

## 本次代码变更的验收

- 20 字段 policy 全程单一来源：`packages/video-studio/src/prompt-contract.ts` 的 `BASE_FIELD_DEFINITIONS` 与 vendor `field-standardizer.js` 的 `CRITICAL_FIELDS` 保持一致，`fieldSpec()`、prompt 格式、delivery guard 读取同一份。
- 相关回归：`prompt-contract.test.ts`、`shot-spec.test.ts`、`single-shot-fusion.test.ts` 88 项通过；narrative early resume / marketing G3 既有回归未改语义（只补充计数/标签）。
- 未落地：上述 P0 “locked brief preflight”、P1 字段派生模板、报告/预算器；这些不应被声称已完成。
