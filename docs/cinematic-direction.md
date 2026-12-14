# 怎样核实一张摄影卡进入了镜头

导演和制片检查每镜时，先看要求拍什么，再看本镜采用了哪条动作。最后把成片中的起幅、变化、落幅和接镜与这些动作逐项对照。卡名、调用次数和文字完整度都不能证明画面已经实现了动作。

## 一张卡如何变成动作

| 原镜头具备的条件 | 可执行的摄影安排 | 应当拒绝的做法 |
| --- | --- | --- |
| 风从左向右吹，树叶翻起露出叶背 | 让先动的一层刚回落，下一层才接到风，叶背短暂闪亮 | 只有远方树影就凭空加风，或反转风向 |
| 主体落进水中，水面随后复平 | 交代主体离水的间距，触水一刻只在落点局部起伏，随后留住余波 | 从另一镜的转场文字推断本镜也有倒影 |
| 人物面部近景，情绪是强忍怒火 | 把变化集中在眉眼或下颌，反应出现又收住 | 对背影、手部、远景或无人镜头安排微表情 |

1. [编译器](../vendor/supermickey/scripts/compile-skills.js)从同一批 Markdown 原件生成两个索引，逐项保留手法、正文行号、节拍、禁词和质检条目。Studio 安装融合桥时重新计算索引并核对内容。原件和索引不一致会中止。
2. [镜头判读](../vendor/supermickey/hyperreality-system/skills/hollywood-cinematography/shot-intent.js)拆分运动方向、支撑器材、速度、焦点和定场目的。主体、景别和脸部可见性分开判断。项目明确无人时，旧稿中的人像词不能授权表演。
3. [技法适配](../vendor/supermickey/hyperreality-system/skills/hollywood-cinematography/cinematic-actions.js)同时要求源卡有对应手法，本镜有可用依据。跨题材可借用落点、透光等物理关系。原片的角色、器材、专名和绝对时钟不会随之进入导演指令。
4. [正式选卡](../packages/video-studio/src/cinematic-skill-policy.ts)先合并作用相同的候选，每镜最多展示八项。当运动方向或固定机位明确时，再从相容卡中找出具体机位操作，优先与主体变化一起放进前两项。镜头已有雾层时，前推可以用近处雾边与远处轮廓的位移差交代纵深。固定机位则可以让受风物体与稳定轮廓互相对照。方向冲突时不主动补一个运动。语义精选会收到源卡的具体手法原文、相对节拍、关联质检条目和本镜可执行动作。最多选两项，同一操作不能选两次。无兼容候选时省去精选调用，模型明确空选也可保留原意。异常响应、未知卡或重复动作中止本次融合。
5. [融合桥](../packages/video-studio/src/vendor-compat.ts)在草稿里写入导演字段。主动作带有从源卡节拍推导出的停留或收束提示，辅动作跟随原有时机。正式时间轴、主体和机位优先。原卡禁词按实际采用范围检查，借用单项物理关系时，原片其他场景的禁词仅作为复核线索。
6. [计时写稿](happywan-timed-writing.md)将本镜校验过的动作带入模型输入，重组导演字段时补回缺少的完整指令。[编译器](../packages/video-studio/src/prompt-compiler.ts)在 G6 和修复后再次校验，丢失动作会报 `HARD_CINEMATIC_DIRECTIVE_LOST`。同一镜改成相反机位、无风、不可见面部等冲突，由[审核器](../apps/server/src/video/prompt-quality-gate.ts)给出对应字段。G6 后只观察，禁止靠后置程序重选或修改已审稿。

## 从哪里查证

| 要核对的问题 | 数据与判据 |
| --- | --- |
| 谁选的，为什么选 | 每镜 `_workloomSkillPlan` 给出路由、候选数量、过滤原因、精选调用状态和入选记录。`selectorCalled=false` 必须结合 `router` 区分无候选与本地选择。 |
| 到底选了什么 | `_cinematicDirectives` 给出卡文件、技能标识、`techniqueTitle`、原文行号和本镜指令。`techniqueHash` 绑定手法原文、行号、相对节拍和关联质检。`directiveHash` 绑定有序动作清单。 |
| 审核收到什么 | `stages.directorSkills.details` 按镜记录导演字段和实际文本中是否同时保留动作。`promptHash` 来自 G6 返回数组里的全文。工作目录中的 `logs/skill-usage/skill-usage.jsonl` 以 `camera-usage/v2` 记录当前运行和 `promptApproved`。写入失败会反映在阶段状态中。 |
| 供应商请求是否带上 | 在传输证据可用时，[正文回读](../apps/server/src/video/gen/cinematography-evidence.ts)核对归档文本、适配器规范化后的正文、导演段落及请求摘要。结果为 `retained` 才有传输证据。 |
| 成片是否照做 | [文本评分器](../vendor/supermickey/hyperreality-system/engines/enhancers/director-optimization-agent.js)只量化字段、时间轴、构图与文本保留情况。空正文为零，未改稿不计迭代。`visualReview=unverified` 表示仍需回看真实画面。 |

源卡有例如“追赶”的情节，不代表任意镜头都具备跟拍目标。静止湖面的跟拍要求缺少主体时，允许明确记录为不适用。若本镜出现沿水面飞行的白鹭，再评估跟随运动。禁止为了提高命中率补出不存在的动作。

## 维护和回归

修改原卡后，通过[统一编译器](../vendor/supermickey/scripts/compile-skills.js)更新正文和兼容索引。新增手法应有能拍的动作、起止条件、节拍和失败判据，并在[逐卡回归](../packages/video-studio/src/cinematic-director-integration.test.ts)补充正反例。应同时检查同题材与跨题材、肯定与否定、当前镜与相邻镜、换机位和删除动作。归档修订另见[服务端源验证](../apps/server/src/video/narrative-draft-source.test.ts)和[写稿回归](../packages/video-studio/src/happywan-timed-writing.test.ts)。

逐卡正例使用每张卡的题材、导演与情绪，构造有依据的动作，再由测试替身选定目标。这个测试能发现无法进入候选、丢失正文和选后丢失指令。它不测自然分布下的入选率，也不代表每张卡的每条手法都能执行。两张卡有相同的拍摄关系时可能生成同一句执行指令。实际改进应结合真实项目中的拒绝原因、请求回读和画面逐项验证。
