---
name: edit-character
description: 在 WorkLoom Video Edit 首次配置人物、建立或更新人设与定妆照、查询版本、切换默认主角、删除角色或发布角色档案时使用。支持跳过初始配置。仅请求拍片时沿用既有选角和视频流程。
---

# Edit 人物档案

在用户选定的 Edit 检出根目录运行命令。核对 `product.manifest.json` 的 `productId` 为 `workloom-ai-video-edit`，阅读该检出的 `AGENTS.repo.md` 和 `docs/character-registry.md`。命令来自当前检出，不把其他项目的文件、账号或授权带进来。若旧版缺少工具，先核对仓库、分支和工作区改动，按用户授权更新检出。

## 首次使用

运行 `node scripts/tools/edit-character-start.mjs --status`。若用户只要体验或没有指定建档，说明可以用当前默认人物试做，也可以用自己的照片和一段自述建档。首次安装随仓默认是李大鹏（Genius）。明确跳过时执行 `node scripts/tools/edit-character-start.mjs --skip`，继续用户的启动任务。用户已给资料或指定操作时直接办理。首次建档不自动改默认选角。

## 操作

以下命令在仓库根运行。可直接用自然语言接收需求，替用户准备私有输入并执行命令，不要求用户会写 JSON。

- 查名单用 `node --import tsx scripts/tools/edit-character.mts list`，查详情用 `node --import tsx scripts/tools/edit-character.mts show <id>`。核对姓名、别名、编号、档案 ID、生效服装和版本。编号与目录名可能不同。
- 新建或更新前读 [资料整理与导入](references/authoring.md)。区分本人陈述、创作建议和虚构设定。有关照片只核实身份来源、授权与造型一致性，不能从长相推断经历。优先整理现有资料，仅补问必要缺口。
- 在仓库外私有目录写输入。创建用 `node --import tsx scripts/tools/edit-character.mts create --input <文件>`。更新用 `node --import tsx scripts/tools/edit-character.mts update <id> --input <文件>`。人设局部更新先合并需保留的嵌套字段。更换图片按整套新版本办理。仅在用户要求时以 `update <id> --default` 切换本地默认。
- 删除前核对精确 ID、当前默认、被引用的版本及恢复路径。在已获明确删除指示且满足工具限制时执行 `node --import tsx scripts/tools/edit-character.mts delete <id> --confirm <id>`。不清空其他用户目录、不删除用户源图。换版、删除旧版本、删除角色是三个不同操作。
- 默认只改本地。每次写入后用同一模式运行 `verify`、`show <id>` 或删除后的 `list`。对照生效身份、角度、原图与副本摘要、服装、无人物和显式选角。告知用户改了谁、存在哪里、谁会看见、如何再用。异常时核对原记录和当前字节再决定下一步。
- 只有用户明确要求提交到指定远端时才读 [发布与验收](references/publish.md) 并执行入库。授权建档、公开照片、收费生成、使用本人声音和发布成片分别判断。不要为建档发起制片或自动收费。

真人 HappyWan 制作另按仓库 `docs/video-task-authorization.md` 绑定任务和选图。每个出镜镜头逐图核对顺序与摘要，空镜不带人像。档案 CRUD 不替代制作审批。商品资料使用商品专用流程，不写进人物清单。
