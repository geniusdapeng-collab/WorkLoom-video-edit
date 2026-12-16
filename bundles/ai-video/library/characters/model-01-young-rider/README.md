# 4 号原创虚构 AI 人物李英子

李英子（`young-rider-01`）是通过纯文字生成的成年虚构女性，约 20 岁，鹅蛋脸、黑色高马尾，穿黑色机车夹克、白 T、深色长裤与黑靴。指定李英子、英子、角色 ID 或「4号模特」可选用。目录名保留历史编号，当前编号以[角色清单](../registry.json)为准。

李英子，朋友们都叫她英子，是20岁的工业设计专业大二学生。她喜欢攀岩、滑板和机车文化，也会画草图、拍运动视频，琢磨一件装备为什么这样设计。她爽快好奇、有点好强，遇到陌生挑战也会紧张；先问清楚、做好准备，再用练习建立信心。分享发现时像和朋友聊天，说具体细节，也愿意承认自己还不知道什么。校园、专业、爱好和经历都是虚构创作设定，不对应任何真实学校、赛事成绩或运动资质。

本轮实际共11次纯文字POST，最终选用8张，另3张背面候选因服装/姿态不合要求未选；未选原图与原始来源在任务私有staging原样保留，输出SHA与排除记录见V2来源，不能把选中8张说成总共只生成8次。

当前唯一版本为逻辑V2：八张分别由真实Seedream纯文字请求生成的2K PNG原件，八次请求均没有图片或参考图输入。front / threeQuarter / closeup / side / back / actionPose / emotionCloseup / handDetail。

- `profile.json`：角色身份/persona/服装保持，V2是唯一portraitSet和唯一active；`kind: generated`，`subjectType: synthetic-digital-human`，`authorization.status: synthetic-no-real-person`。
- `portrait-sets/v2.json`：相对路径、服装与精确八角度声明；`portraits/v2/*.png`保留供应商原始字节。
- `provenance/v2.json`：每张实际model/created/安全trace、纯文字请求/提示词SHA、输出PNG尺寸/字节数/SHA-256。`provenance/v2/`内逐张dispatch与来源收据按原字节保留。未返回的provider task_id为null，未编造seed或供应商签名。
- 旧imagegen V1图片、版本文件、provenance、审批记录与profile条目已按所有者要求删除；运行期不再提供V1 pin，也不会回落到旧图。

所有图片不缩放、不裁切、不重编码、不修脸、不改背景。采用可移植旧兼容结构，运行时scope为`legacy-current-bytes-only`；原图与来源metadata进入bundle完整性索引。视觉审阅仅说明本任务所见的成年虚构人物、角度与造型连续性，不是生物识别或人工审批；请求watermark=true如实留痕，隐式水印仍未验证。
