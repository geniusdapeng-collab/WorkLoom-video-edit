# 拍摄前如何核对物件、动作与镜头

审片先分开三个问题。客户指定了什么，实物在这个距离能看到什么，镜头应该怎样呈现它。前一个环节想象出的特征，即使后来在多个字段重复，也没有获得新的事实依据。

## 从场景到请求

1. 主题和场景设计区分客户原话、建议受众和测试备注。原片录音与后期音乐、排字分别列入制作要求。没有出镜人物时仍遵守已经指定的画外音。
2. [场景校验](../packages/video-studio/src/requirement-contract.ts)检查每场的道具、关键元素、目的和动作。缺少依据的高风险特征触发 `REQUIREMENT_VISUAL_FACT_UNVERIFIED`。反馈只给结构位置与类别，沿用受限的场景修订流程，避免把私有原稿或错误答案复制给下一轮。
3. [计时写稿](../packages/video-studio/src/happywan-timed-writing.ts)将原稿与写稿用副本分开。当前镜、前后镜及已写内容都需要隔离未经支持的细节。原稿、时长和批准记录保持原样。`grounding.json` 记录当次风险和摄影指令。引擎仍需为本镜写出动作因果和可见光影。
4. [G6 校验](../apps/server/src/video/prompt-quality-gate.ts)要求审核者对照具体部位与尺度。程序也独立检查物性、同名物件的约束、风光方向与已选摄影动作。即使审核者给出通过，只要仍有阻断项，就不能进入正式资格。可修复的问题只允许修订指定字段一次，再对整份结果重复校验。不得在签发后替换任何词语。
5. [摄影卡的执行记录](cinematic-direction.md)止于文字和请求证据。[正式回读](service-film.md)还须对照签名、来源和传输摘要。实际镜头的焦点、光线和动作完成度要看片。独立后期如需切点对照，可按[后期说明](full-chain-post-native.md)为 Film 加上 `--review-cuts`。它生成成对帧，未给画面打艺术分。

## 举例与判断边界

| 现象 | 处理 |
| --- | --- |
| 陶壶表面凭空增加附着物，木梁覆盖鳞片，裸眼特写看见分子结构 | 标记 `PHYSICAL_TRAIT_UNGROUNDED`，核对承载物和尺度。可以通过反光或遮挡变化说明形状 |
| 需求明示幻想造型，或画面原本就是动物和织物 | 核对所在分句、明确主体、肯定或否定。许可只属于对应物件，邻近的杯子不能继承猫的毛发 |
| 同一灯罩跨镜从黄铜变为玻璃，卡扣数量改变 | 以同名且明确指定的属性作比较。发现 `PHYSICAL_ANCHOR_DRIFT` 时核对冲突镜。单位等价或镜头景别变化不会改变实物 |
| 风向或主光从原要求的左侧改到右侧 | 明确且唯一的方向与镜头相反时报告 `PHYSICAL_DIRECTION_DRIFT`。没有约定时不凭空固定方向 |
| 机位锁定后改成前推，或本应有风的动作变成无风 | `PHYSICAL_CINEMATIC_CONFLICT` 指向实际矛盾字段。已选动作消失时报 `HARD_CINEMATIC_DIRECTIVE_LOST` |

[物性规则](../packages/video-studio/src/visual-grounding.ts)覆盖表面覆盖物、边缘纤维、不可见尺度、组织器官、无因损伤和额外零件六类风险。规则检查文字，不具备任意物种鉴定、照片真伪识别、复杂空间模拟或跨镜像素追踪能力。陌生材质、多义语句和有意变形仍可能误判。遇到明确例外，应补充准确的造型约束和可验证参考，保留原始依据，再走同一个审核流程。

## 余额和任务额度

[本地文字网关](../scripts/tools/lib/provider-budget-gateway.ts)的认证查询 `GET /budget/preflight` 返回 `textAccount`、`budget` 和 `ready`。余额按 [DeepSeek 账户余额接口](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/) 分币种读取，不换算或相加。任务账本单独记录已用、预占、剩余、冻结和过期状态。正余额只能证明查询时有可用余额，无法保证整个任务的结算金额。

正式网关会在文字发单预占前查余额。结果不可核实时返回 `BUDGET_TEXT_BALANCE_UNVERIFIED`，余额不足时返回 `BUDGET_TEXT_INSUFFICIENT_BALANCE`。两种情况都不会产生本次新预占。若已预占、发单后才收到 [402](https://api-docs.deepseek.com/zh-cn/quick_start/error_codes/)，会区分余额错误并冻结原记录。保持未决费用，不自动再发、充值或撤销占额。视频资格签发和视频费用继续独立核验。

## 回归入口

[Studio 物性与现场声](../packages/video-studio/src/visual-grounding.test.ts)、[服务端独立审核与传输校验](../apps/server/src/video/prompt-quality-grounding.test.ts)、[余额和并发边界](../scripts/tools/provider-budget-preflight.test.ts)、[逐镜时钟](../scripts/tools/film-clock.test.mjs)与[处理者、切点证明](../scripts/tools/lib/film-evidence.test.mjs)分别覆盖正常、否定、错误和篡改样本。试验可使用本地回包，不能把替身给出的批准当成生产授权。

## 常识检查和当场修补

G3 和 G4 监制把可局部处理的疑点标在建议里。当前尝试已通过的相关建议以「常识检查」开头，作为待核实的问题传给 G6。建议不可授权改写原件。硬性需求矛盾和原生结构错误沿用原有阻断规则。前期结构校验给场景作者一次按位置修正并重新提交该阶段完整结构的机会。

G6 每镜在原有一次语义评审里，除了五个二元检查，还要返回顶层数组 `commonSense`。常识检查独立于词表，无规则命中也要核验主要对象。每个问题字段合并为一项，至少一项。字段名必须属于本镜可审范围，证据须逐字存在。以下是评审回答的一条记录。

```json
{
  "field": "props",
  "evidence": "石子在空中悬停",
  "expectation": "写实镜头中没有支撑的石子松开后应受重力下落。",
  "verdict": "conflict",
  "repair": "保持原构图，让松开的石子落向水面。"
}
```

- 合理的细节为 `plausible`，省略修复建议。明确的虚构规则按客户设定判断。
- `conflict` 表示矛盾，`uncertain` 表示依据不够却写成确定细节。两者都需要替代方案，和其他语义问题合并，每个受影响镜头至多一次内容修补。没有问题的镜头不交给修补器。
- 评审漏答、重复、伪造证据或要求越权修改会被拒绝。符合条件的格式错误可按原策略技术纠正一次。模型服务失败、额度不足或回执不明不能靠内容修补解决。
- 修补后重新编译和复验。只有本次评审内请求及其依据未变且有可信通过证明，才可复用。相邻镜头依赖变化可能引发复审。报告保留 `initialCommonSense` 和复验后的 `commonSense`，自动检查中可查 `prompt-common-sense`。
- 复验通过后在同一轮进入 G7。个别镜头修补无效时记录隔离状态，保留其他镜头结果，但不授权发送不完整镜头包。不能推定退出本轮后的任意新作业都能只重跑一镜。

[常识复审与防重复回归](../apps/server/src/video/prompt-quality-gate.test.ts)采用隔离的本地模拟模型响应。这个机制不另设常规模型请求，评审文本仍计入用量，修补、复验也可能产生费用。
