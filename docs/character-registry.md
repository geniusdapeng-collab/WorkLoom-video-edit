# 内置角色库与默认模特（2026-10-24）

本仓默认1号是 **李英子（`young-rider-01`），常用称呼英子**。她是本任务从纯文字开始重新生成的原创虚构AI成年女性：约20岁、鹅蛋脸、黑色高马尾、朝气蓬勃，黑色机车夹克、白T、深色长裤与黑靴。

李英子常被叫作英子，设定为工业设计专业大二学生，喜欢攀岩、滑板、机车文化和运动摄影。她好奇、爽快，有一点要强，也会面对新挑战时紧张；习惯先准备、再练习，像和朋友聊天一样分享发现。这些个性与履历都是虚构设定，完整角色基线在profile的identity/persona/biography中。

唯一事实源：[`registry.json`](../bundles/ai-video/library/characters/registry.json)；目录说明：[`characters/README.md`](../bundles/ai-video/library/characters/README.md)。

| 编号 | 姓名 / ID | 当前用途 | 档案与版本 |
|---|---|---|---|
| 1 | 李英子 / `young-rider-01` | 默认原创虚构AI模特 | `model-01-young-rider/profile.json`；唯一版本`portraits/v2` |
| 2 | 陈卓 / `chen-zhuo` | 原旗袍人物，显式点名时使用 | 历史路径 `model-01-chen-zhuo/profile.json`；`portraits/v3` |
| 3 | 林予安 / `lin-yu-an` | 原2号原创虚构AI，显式点名时使用 | 历史路径 `model-02-lin-yu-an/profile.json`；`portraits/v1` |
| 4 | 李大鹏 / `li-dapeng` | 本人提供的真人定妆照，显式点名时使用 | [档案](../bundles/ai-video/library/characters/model-04-li-dapeng/profile.json) · [十四张定妆照](../bundles/ai-video/library/characters/model-04-li-dapeng/portraits/v2) |

1 至 3 号角色各有八张标准定妆照。4 号保留本人提供的十四张科技 CEO 风定妆图。当前编号以 registry 与 profile 为准，目录名保留历史编号。更换默认角色时，已有项目仍按原 ID、路径、版本绑定人物。

## 默认与显式人物

角色库消费方读取 `registry.json#defaultModel`；未显式指定出镜模特时选择李英子。原镜头明确指定人物时优先逐人绑定，姓名/别名无法唯一匹配则明确失败，不用默认人物补位；空镜、产品或环境镜头没有出镜人物证据时不带入人物。

```jsonc
// 显式使用新默认1号
{ "shotId": "S01", "character": "李英子", "costume": "黑色机车夹克、白T与深色长裤" }
// 陈卓现在是2号，身份与历史旗袍资产继续保留
{ "shotId": "S02", "character": "陈卓", "costume": "月白色苏式改良旗袍（w1）" }
// 林予安现在是3号
{ "shotId": "S03", "character": "林予安" }
// 指定李大鹏的第二版定妆照和对应服装
{ "shotId": "S04", "character": "李大鹏", "portraitVersion": 2, "wardrobeId": "w2" }
```

## 李大鹏人设

[阅读人物小传与表演建议](li-dapeng.md)。英文名 Genius 取意“天生我材必有用”。受乔布斯影响，他毕业后选择了产品经理这份工作，希望让世界变得美好一点点。

李大鹏是千问 AI 产品经理，平时用“用 AI 搞经营的产品经理”介绍自己。他说自己既严谨，又有文人的浪漫。想知道两杯手冲有什么差别，他会专门做实验。到了野外，他喜欢和朋友坐下来喝咖啡，慢慢感受一个地方。

2026 年 12 月，李大鹏本人补充了职业履历、独立开发 WorkLoom 的经历和生活自述。他爱说、爱钻研，讲得清复杂系统怎么一步步做出来，也坦言限时心算慢半拍。十年没见的大学同学说他胖了，他拿模型能力的增长打趣自己。这段话收在 `persona.personalAnecdote`。职业年限、模型跨度、代码规模和作息都保留回顾时点，不充当实时指标。

`persona.interests` 记录中餐、法餐、手冲、茶、酒、自驾露营和技术实验。`sceneBehavior` 里的日常动作是表演建议。选角传入完整人设，创作时按需取用。笑话不作固定台词，爱好不作必拍项目，外貌仍以本人的定妆照为准。

[角色档案](../bundles/ai-video/library/characters/model-04-li-dapeng/profile.json)用 `identity` 和 `biography` 保存公开背景和本人的职业自述。职业定位来自[鹏经理主账号](https://github.com/geniusdapeng-collab/pengmanager-codex/blob/ac415c003b00c284a577a2aad77fcaa616984032/src/domain/identity.mjs#L7-L29)与[关于李大鹏](https://pengmanager.com/zh/about)。企业产品经历、2017 年起聚焦行业应用和个人探索的范围见[署名文章末尾的作者简介](https://pengmanager.com/zh/articles/where-autonomous-operating-system-fits)。

`persona` 给出生成时的表演和表达建议。判断依据可看[对交付结果的追问](https://pengmanager.com/zh/articles/not-a-toolbox-complete-business-map)、[让一线少重复一次](https://pengmanager.com/zh/articles/low-friction-fact-recording)和[怎样复盘一个改变判断的细节](https://pengmanager.com/zh/articles/experience-to-organizational-capability)。这些建议只用于塑造角色。讲工作时先说判断，再给依据。拍生活时让体谅和好奇体现在具体反应里，不强加职业介绍、台词、家人或个人往事。作品中的情节不构成本人经历证明。

## 李大鹏的定妆照与用途

用姓名、Genius、`li-dapeng` 或「4号模特」选人。当前仅保留科技 CEO 风 v2，与 w2 服装对应。全身照用于核对服装和身形，近照用于核对五官、发型和眼镜。左右按人物朝向画面的方向标记。可在[来源清单](../bundles/ai-video/library/characters/model-04-li-dapeng/provenance/v2.json)核对每张 JPEG 的视角、尺寸、字节数和 SHA-256。

本人授权在 Edit 公开仓库中保存实名档案与这组照片，并用于《我的家乡沂蒙山》。其他用途需另获本人授权。选角时读取档案，实际提交真人素材时还要核验本次用途、平台要求和实际请求。档案没有代填供应商认证 ID，也不授予影片外发权限。

## 服装版本是身份参考的一部分

`loadCharacterEntry(dir, { wardrobeId })` 现在按定妆照版本的封存 `wardrobeHash` 选择版本，而不是在切换服装后继续复用 active 基线图。比如角色档案 `w1` 是日常夹克，新片使用 `w2` 赛车服时，必须有独立封存的 `w2` 定妆照版本；只有文字服装、没有对应 front/closeup 和其他验收角度时，G5/G7/G8 会 fail-closed。

这条规则同样服务于“同一人物不同作品、不同服装”的通用场景：身份保持同一人，服装由所选 wardrobe 版本保持同色系、同分区、同标识和同结构。不能把商品包装、商品车身或其他镜头的配色自动迁移为人物服装。

## 来源与核验边界

本轮实际共11次纯文字POST，最终选用8张，另3张背面候选因服装/姿态不合要求未选；未选原图与原始来源在任务私有staging原样保留，输出SHA与排除记录见v2来源，不能把选中8张说成总共只生成8次。

李英子使用`kind: generated`、`subjectType: synthetic-digital-human`、`authorization.status: synthetic-no-real-person`。当前激活逻辑v2，真实Seedream八次独立纯文字请求没有任何图片输入。[`provenance/v2.json`](../bundles/ai-video/library/characters/model-01-young-rider/provenance/v2.json)记录真实model/created/安全trace、完整提示词和请求SHA、原始2K PNG的SHA/字节数/尺寸；逐张dispatch/来源JSON保留在同版本目录，原PNG不重编码、不缩放、不裁切、不修脸、不换背景。未返回的provider task_id为null，未编造seed；请求watermark=true如实记录，隐式水印未验证。

旧imagegen V1八张PNG、V1版本文件、原provenance、V1审批记录与profile条目已按产品所有者要求彻底删除，运行期无法再按V1读取或回落到旧图。V2是李英子唯一保留的定妆照版本；陈卓与林予安的既有版本不受影响。

逻辑v2使用相对路径旧兼容结构，runtime scope为`legacy-current-bytes-only`。原图、profile、V2版本和来源metadata均由bundle逐资产SHA保护，当前V2所有者用途授权记录在角色档案`reviews/`与`gates.jsonl`。视觉连续性审阅不是生物识别身份认证；独立供应商来源检查与所有者用途授权各自保存，不把byte verification当作全部验真。

## 加角色与完整性索引

1. 新增独立角色目录，写profile、定妆照不可变版本与可核对的来源记录。
2. registry追加唯一ID、唯一编号、姓名/别名、相对档案路径；profile编号同步。
3. 换默认时显式改 `defaultModel`，默认角色编号设为1；其它角色顺延，保持既有ID和历史路径。
4. 把随包运行资产加入 `bundle.json#workloom.provides.library` 并更新相应SHA与清单摘要。稳定包另需可信Ed25519签名。新增运行期账本和审阅记录不自动入索引；已在 `provides.library` 声明的历史 `gates.jsonl` / `reviews/*.json` 仍由对应资产SHA保护，保留原字节，不按未登记运行记录处理。README不入索引。

官方门禁：`node scripts/verify-builtin-character-assets.mjs`；资产测试：`pnpm vitest run packages/video-studio/src/builtin-character-library.test.ts`。角色读取/选角实现是 `packages/video-studio/src/character-archive.ts`；正式行业包装载入口是 `packages/base/bundles/assembly.ts#loadVerifiedBundleManifest`。

角色资产随仓存在不代表模型、供应商账户和后期环境已经就绪。真人肖像仍走供应商授权素材通道；虚构AI档案不主张真人授权，也不能替代真人肖像许可。
