# 在 Edit 中保留 480p 原片画布

适用于已取得授权服务的真实原片，需要在本机按原顺序输出单母版的项目。入口为 [full-chain-film.mts](../scripts/tools/full-chain-film.mts) 的独立命令行。固定 Film 工位、云端生成、自动接续和其他交付分辨率沿用原有规则。

## 默认交付和无封面例外

先读[封面设计师与工作台接续流程](ai-video-workbench-guide.md#331-设计封面并在原作业完成后期)。验片、试混和交付用不同目录，保留原件。默认需要设计稿、知识库引用、独立封面和实际入片。只做本地组装同样需要满足这些条件。封面和声音要求取自冻结片单，工具参数无法豁免。用户后续要求改版时，保存单独的后期修订依据、来源摘要和变更范围，保留生成审批原文。

通过[服务原单](service-film.md)提供透明标题层，或在封面设计稿中明确关闭人物卡时，工作流自动选择单画面版式（`--cover-hero subject`）。底图可以是有人物的首镜。透明层仍须绑定首镜第 0 秒、关闭人物卡并核对 PNG 摘要。直接调用下方独立命令时，须显式提供对应版式。

## 开始前

保留同一次制作的原始片单、Brief、审批及逐镜服务回执。读取原服务的成功记录，逐项核对项目、镜号、任务、素材、脚本版本、授权和文件 SHA-256。仅将逐镜核实的文件复制到独立工作目录 `$WORK/clips/$PROJECT/<shotId>.mp4`。核对复制件与原件字节一致。任何任务状态未知、素材缺失、来源或授权不清时，先回读该任务，禁止凭空补片或另发生成。

在仓库根目录，用只含本地媒体工具设置的隔离环境执行。下方变量分别指向原始片单、原始 Brief、项目号、隔离工作目录和专用交付目录。`WORKLOOM_FILM_BUDGET_RELAY=1` 使脚本只读进程环境，避免加载本地秘密文件。运行前应清空进程内其他服务凭据。

```sh
WORKLOOM_FILM_BUDGET_RELAY=1 node --import tsx scripts/tools/full-chain-film.mts \
  --shots "$ARCHIVE_SHOTLIST" --brief "$ARCHIVE_BRIEF" --project "$PROJECT" \
  --work-dir "$WORK" --out "$DELIVERY" \
  --assembly-mode post-only --assembly-reason "逐镜服务回执单独留存，缺本项目本地 Film 生成回执" \
  --stages compose,bgm,cover,master --aspect 16:9 --resolution 480p --fps 24 --frame-interp fps \
  --cover-platform bilibili --cover-hero subject --cover-plan "$COVER_PLAN" \
  --cover-title-layer "$COVER_TITLE_LAYER" --cover-intro-seconds 2.5 \
  --xfade 0 --native-audio 1 --color-mode preserve --no-title-card \
  --bgm-track "$MUSIC" --bgm-declared-program-mix --bgm-policy keep-all \
  --no-danmaku --no-sfx --no-hook-sfx
```

示例适用于已批准的横版混音，使用有权使用的本地曲目 `$MUSIC`。设计稿 `$COVER_PLAN` 指向首镜第 0 秒，采用无人物卡版式，包含 `$COVER_TITLE_LAYER` 透明 PNG 的 `titleLayerSha256`。首镜按 2.5 秒展示及淡出标题，正片不截短。画布与平台按实际需求指定。只保留原声的任务去掉 bgm 阶段和混音参数，添加 `--no-bgm`。需要静音封面片头时只传设计稿，去掉透明层参数及稿件中的叠层摘要，按实插帧数增加总长。若合同只要求独立图，保留设计稿并使用 `--no-open-with-cover`。实际帧数、时长和画幅要与冻结需求分别核对。纯参数预检可在新的空工作目录加 `--dry-run`，不会证明真实片段合格。

## 可用条件和失败处理

- 独立 CLI 必须显式给 `--assembly-mode post-only` 和至少八个字符的理由。片单顶层已写 `"resolution": "480p"` 时可以省略分辨率参数。出现 `NATIVE_480P_QUALITY_CONFLICT` 时核对交付要求，原生 480p 与 HD、UHD 或增强选项冲突。
- 显式指定后期阶段，至少包含 `compose`、`master` 或 `deliver` 之一，确保逐镜探测执行。前期、镜头生成、返修计划或统一配音开关会触发 `NATIVE_480P_POST_STAGES_REQUIRED`。项目级后期禁止 `--only`。
- 画幅支持 16:9、9:16、1:1 和 4:5。开始日志列出预估画布。正式合成使用各镜相同的实测显示尺寸，要求两轴均为偶数、短边恰好 480、宽高比相对声明偏差不超过 3%。这个容差用于兼容编码尺寸对齐，例如 832×480。尺寸不符报 `NATIVE_480P_SOURCE_MISMATCH`，不自动裁切、放大或缩小。显式请求 `--native-audio 1` 且有原片缺音轨时，报 `NATIVE_480P_AUDIO_MISSING` 并指出镜号。
- 缺本地生成回执时，`$WORK/logs/$PROJECT/stages.jsonl` 保留降级记录。核对 `$DELIVERY/current.json`、对应发布目录的 `<project>-delivery-manifest.json`、`assembly.mode`、`assembly.reason`、`assembly.shotReceiptsMissing`、片单哈希及当前媒体技术质检。服务原始回执需单独留存。外部组装声明不能代替服务审批、正式自动接续回执或观影验收。

离线回归使用 `node --import tsx --test scripts/tools/full-chain-post-native.test.mjs`，覆盖参数、错误分支、尺寸校验和单母版外部来源声明。

交付清单另列出 [逐镜验片页](film-review.md) 和对应 MP4 的摘要。用同目录的网页对照实际切点、画面和原声。


## 验收状态

检查同一发布指针的 `coverProof`、`publish.completeVideo`、`publish.recommended` 和 `growth.video.post.quality`。技术检查通过仍可能是封面草稿。不要把 `compose,master` 导出的干净文件当作已入片的成片。未通过封面核验时，保留原片和回执，仅补本地后期。独立组装的来源声明保留在 `assembly` 中，不会因此取得自动生成的来源认证。

## 逐镜时长与原声

[服务原单接续](service-film.md)会传入 `--service-receipt`。服务验签涵盖当前片单、镜头顺序、原始任务和原片字节。旧片缺这类凭据时仍按外部组装记录来源缺口，不能补签。

合成先按片单逐镜累计时长，再把累计切点取到最近的整数帧。相邻切点相减得到每镜帧数。若指定并通过节奏方案核验，使用方案中的分段时长。实际转场每次按整帧重叠扣减。封面叠字不增加片长，独立片头按实插帧计入总长。

例如 24 fps 的 5、7、10、5、3 秒五镜，硬切目标依次为 120、168、240、120、72 帧。假如原片每镜多一帧，只在工作副本截去对应的帧与音频尾段，成片为 720 帧，切点在 5、12、22、27 秒。原文件及其摘要保留。少帧、原声缺失或过短、禁止裁切、保护区被切断或片单总时长冲突时中止。历史本地回执若没有冻结需求、交接版本、指定原声或节奏方案，恢复时可能按原片实测时长工作，日志的 `clockSource` 会标明 `historical-source`，不能据此声称旧稿标称时长已兑现。

检查工作目录中的 `post/<project>/master-raw.av-sync.json`。其中 `measuredShots` 逐镜列出来源摘要、实测时间、裁切帧数、处理后读数。`frameContract` 给出目标切点和总帧数。母版及变体还须重新解码核验。颜色处理失败时查阶段日志中的 `failure`、`subprocess`、`inputSha256` 和 `selected`，区分工具返回码、信号终止与选回原片。工位失败会阻止交付。

## 无对白诗文和试混

项目平台依次取显式指定、冻结需求、片单平台和外部需求文件，均未指定时使用“通用”。封面可另选画布规格。没有明确发布平台时，横版沿用横版画布、竖版沿用竖版安全区。无对白诗词、风光等项目若首尾镜确有可追溯的视觉构图与收束动作，可自动登记视觉开场，不默认增加口播或钩子音效。无可用依据仍保留缺卡提示。诗词封面可显式使用 `--theme 文化诗词`，账号已锁定的字体与色板优先。

在上方示例的 `--stages` 中加入 `subtitle`，再传 `--poem-track "$CUES"` 和 `--subtitle-mode both` 可同时得到烧录及旁挂字幕。文件为 UTF-8 JSON 数组，按正片时间填写秒数，精度到 0.01 秒。例子如下。

```json
[
  { "start": 0.75, "end": 4.83, "text": "兰舟才过石桥东，" },
  { "start": 23, "end": 30, "text": "一弯新月泊芦丛。" }
]
```

每条为 1 到 18 字的单行纯文本，按时间排序，不能重叠或越过正片。该模式与对白、持续字幕、片头标题及弹幕互斥。没有账号锁定字体时使用霞鹜文楷。明确选择 `--bgm-track` 时，在开始处理前核验路径、可读音频与摘要。试混曲目使用当前作业文件或已授权曲库，不借用其他作业的相邻目录。

离线回归可用 `node --import tsx --test scripts/tools/film-clock.test.mjs`。实现见[逐镜时钟](../bundles/ai-video/connectors/post-bridge/film-clock.mjs)、[合成](../scripts/tools/compose-film.mts)和[回读](../scripts/tools/generation-quality.mjs)。底层裁切采用 FFmpeg 的 [trim](https://ffmpeg.org/ffmpeg-filters.html#trim) 和 [atrim](https://ffmpeg.org/ffmpeg-filters.html#atrim)，实测帧数来自 [ffprobe](https://ffmpeg.org/ffprobe.html)。
