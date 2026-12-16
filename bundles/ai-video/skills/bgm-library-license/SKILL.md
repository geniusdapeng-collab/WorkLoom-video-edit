---
name: bgm-library-license
description: BGM 配乐师的只读选曲与许可合规指南，覆盖本地曲库、随包授权精选库、用户指定文件、许可白名单、TASL 署名和证据留存。
---

# 曲库与许可（能不能商用，取决于许可，不取决于"是不是 AI 生成的"）

## 一、正式后期如何取曲

Film、服务自动后期和素材剪辑都通过 `bgm-composer` 的 `selectBgmForPost` 选曲。正式后期不联网取曲，原曲库和已有索引只读。

| 来源 | 如何使用 | 证据 |
|---|---|---|
| 客户或工位的本地曲库 | 读取 `WORKLOOM_BGM_LIBRARY_DIR` 所指目录及工位曲库的 `tracks.json`，同 ID 优先取显式索引。过滤许可、文件、路径和简报禁忌，按本片需求排名。 | `local-custom` 或 `local-workbench` |
| 机主已声明可商用的纯音乐包 | 未配置客户索引、原包也没有索引覆盖时，可递归读取机主原包的子目录。先按目录提示筛选，再实测候选。完整打标索引优先。 | `owner-pack`，注明依据来自机主声明，逐曲上游许可文件未随包提供 |
| 随包授权精选库 | 自动选曲没有可用本地候选时检查，仍须通过许可、实际文件与哈希检查。 | `local-curated`，回执记录使用原因 |
| 用户明确指定的曲库 ID | 只匹配指定曲目，仍要核对许可及当前字节。 | `scoring.pinned=true` |
| 用户指定的作业内文件 | Film 先校验允许路径、读取权限、音频流及 SHA-256。专岗再次核对哈希并分析选段，不把该文件登记到商用曲库。 | `user-provided`、`user-provided-unverified`、`licenseInfo.commercial=null`，不作商用授权保证 |

候选均不可用或指定曲目不能使用时，明确报告失败，禁止自动作曲或用别的文件顶替。选中后须用同一份音频完成混音并核对 SHA-256。低层历史工具 `bgmwrite.fetch`、`bgmwrite.best` 和 `bgmwrite.compose` 保留于桥接工具目录，正式制作及失败处理均不调用这些工具。

### 一·一、曲库打标（把"手上这批音乐"变成可检索曲库）

客户或工位可在制作前用 `bgmwrite.tag` 或 `bgm-cli tag` 将原包打标到独立索引目录，保持原曲库只读。打标遵循下列要求。

1. **许可必须先声明**（`license` 必填且落在可商用白名单）：来源不明的音频不许入册（围栏 G-BGM8）；
   覆盖既有曲库索引必须显式 `allow_overwrite=true`，避免一次误调用冲掉客户积累的曲库；
2. **不许猜**：拍速拿不到稳定周期就 `bpm=null, confidence=low`；响度/真峰值/削波证据/结构分段/频谱/
   静音逐首都写进 `tag-evidence.json`；内嵌 ID3 元数据优先于文件名（文件名常是简写），两者都缺就留空；
3. **低置信要人审**：`confidence.style=low` 的曲目允许入册兜底，但用于客户交付前须人耳复核（围栏 G-BGM9）。

### 一·二、曲库搬迁与索引

- 相对路径索引随经授权的分发副本一起迁移，避免把旧机器的绝对路径带给用户。禁止向只读原包写入副本、索引或缓存。
- 绝对路径索引迁移时，通过独立维护工具重新绑定并核对文件大小或 SHA-256。逐项记录 `matched / missing / ambiguous`，保留原索引。
- 后期专岗将 `WORKLOOM_BGM_DISCOVER` 设为 `0`，不会遍历其他用户目录寻找曲库。客户配置的索引与机主原包分开使用。

### 一·三、外部曲源与历史工具

低层工具支持检索、下载和缓存已配置的外部曲源。目录标签只能描述风格，不能授予录音的使用权。另行授权的曲库维护应先核对录音、使用范围、订单、来源和署名要求，登记后再供专岗读取。未经授权不抓取音乐，不绕过平台鉴权，不将凭据写进索引或回执。

桥接层的 `sources.mjs` 保留三种 `catalog` 目录预设，供独立维护时查阅。

| catalog | 风格 | Jamendo 标签 | Freesound 检索词 |
|---|---|---|---|
| `western-pop` | 欧美流行、电子和舞曲 | pop / dance / electronic | pop music loop upbeat |
| `chinese-classical` | 中国古典和国风器乐 | traditional / chinese / world | guzheng erhu pipa dizi chinese traditional |
| `cinematic-score` | 管弦、氛围与影视配乐 | soundtrack / classical / cinematic | cinematic orchestral score |

独立维护时首次启用或更换外部来源需遵守 G-BGM6。仅使用已授权 API 或客户自建索引（G-BGM7）。下载前核实许可，缓存留存 SHA-256。桥接层由 `WORKLOOM_BGM_CACHE_DIR` 指定缓存，缺省为 `~/.workloom-bgm/cache`。`WORKLOOM_BGM_MAX_DOWNLOAD_BYTES` 指定单次下载上限，缺省 80 MiB。上述选项均不改变正式后期的离线选曲流程。

## 二、许可白名单（可执行口径，围栏 G-BGM5）

| license | 可商用 | 需署名 | 备注 |
|---|---|---|---|
| `cc0-1.0` | ✅ | ❌ | 公有领域 |
| `cc-by-4.0` | ✅ | ✅ | 署名即可商用 |
| `cc-by-sa-4.0` | ✅ | ✅ | 衍生作品需同许可分发（注意：会传染） |
| `royalty-free` | ✅ | ❌ | 以平台条款为准（留存订单/授权号） |
| `workloom-self-generated` | ✅ | ❌ | 本仓自算合成 |
| `cc-by-nc-4.0` / `cc-by-nd-4.0` / `cc-by-nc-nd-4.0` | ❌ | — | 商用一票否决 |
| 未标注 / 来源不明 | ❌ | — | 按不合规处理（fail-closed） |

**没有"先用了再说"**：许可不明的曲目不得进商用交付；`G-BGM1` 要求新曲库首次入片走人审。

## 三、署名（TASL）怎么做

CC BY / CC BY-SA 系许可要求署名，格式用 **TASL**：

```
"曲名（Title）" — 作者（Author） · 来源链接（Source） · 许可（License）
```

工位行为：`bgmwrite.mix` 带 `attribution_out=CREDITS.md` 时自动落盘署名文件；
`bgmread.library --attribution-out` 可在选曲阶段就出署名，便于提前排期。
**署名文件属于交付物的一部分**：随片说明/发布文案一起交付，不能只留在工位。

## 四、AI 生成音乐的许可陷阱（最容易踩的坑）

| 项目 | 代码许可 | 模型权重许可 | 能不能直接用在商用交付 |
|---|---|---|---|
| Meta **MusicGen / AudioCraft** | MIT | **CC-BY-NC 4.0（禁止商用）** | ❌ 不能（除非另行取得授权） |
| Mubert（商业 API） | — | — | ✅ 官方称生成/流式音轨免版税可商用（以合同为准） |
| 自算合成（本仓） | 本仓自有 | 无第三方权重 | ✅ |

结论：**"AI 生成的"不等于"没有版权风险"**；权重许可、训练数据来源、平台条款都要看。

## 五、接入外部曲库的纪律

1. 曲库目录 + `tracks.json` 由客户/工位提供（契约见 `library/bgm-library/README.md`），工位**不下载、不转存**；
2. 每首曲目登记：标题/作者/来源/许可/路径/BPM/时长/情绪/题材；
3. 商用交付只检索 `commercialOk=true` 的曲目；NC/ND 在检索阶段就被过滤；
4. 新曲库首次入片走 `G-BGM1` 人审；复用已核验曲目自动放行；
5. 平台凭据（API key / license token）只进受控秘密存储，**不进文件、不进日志、不进事件**。

## 六、与常见音乐库的关系（2026-09-22 核验口径）

- **Jamendo**：开发者 API 明确区分 **Non-Commercial / Commercial** 两种计划；曲库内 CC 许可混杂，
  NC 曲目商用需另行授权 → 只接 Commercial 计划并逐曲登记。
- **ccMixter / Free Music Archive**：逐曲 CC，需自动过滤 NC/ND 后使用。
- **Mubert**：商业 API，输出称免版税可商用；需登记合同/订单号作为授权证据。
- **Tunetank MCP 端点（第三方 MCP 服务）**：**未在本机验证**其可用性与条款，接入前必须自行核验（不要因为"无需 API Key"就跳过合规）。

## 七、留证（出问题能自证）

每次交付必须能回答：**这首曲子的许可文件/订单号在哪、署名有没有随片交付、谁在什么时候核验的**。
Film 的 `bgm.postSelection` 与素材剪辑的 `bgmAgent.picks[]` 记录 `license`、`licenseInfo`、`licenseNote`、`attribution` 和 `track.sha256`。审批记录、订单与 TASL 署名文件按适用要求独立保存。

## 八、失败模式（症状 → 检测器 → 处置）

| 症状 | 检测器 | 处置 | 案例 |
|---|---|---|---|
| NC/ND 曲目混进商用交付 | 许可白名单过滤 + `G-BGM5` 硬闸 | 阻断并换曲；检索阶段只取 `commercialOk=true` | FC-BGM-003 |
| 需署名却没出 TASL 文件 | 交付物清单校验（`CREDITS.md` 是否随片） | 补署名后再交付；署名文件属交付物的一部分 | — |
| 许可未标注/来源不明仍被使用 | `license` 必填 + fail-closed 判定 | 按不合规处理：拒收，禁止"先用了再说" | FC-BGM-004 |
| 网页爬取/绕过鉴权取曲 | `G-BGM7` 一票否决 | 阻断并留痕；只允许公开 API 或客户自建索引 | — |
| 平台凭据进了文件/日志/事件 | 秘密扫描 + 凭据只从环境变量读的纪律 | 立即轮换凭据；按事故处理并清污 | — |
| 新曲库首次入片未经人审 | `G-BGM1` 审批记录检查 | 阻断入片，补审批后再用 | — |
| 低置信（style=low）曲目直接用于客户交付 | `G-BGM9` 人耳复核记录 | 补人耳复核；无记录不得交付 | — |
| 自动选曲没有合格音源 | `sources`、`rejected`、`notes` 与 `BGM_NO_AUTHORIZED_TRACK` | 核实本地和随包曲库许可与文件，不合成替代曲 | FC-BGM-005 |

## 知识库引用

> 知识库：library/bgm-kb/ — SCORE-005 音乐许可合规速查（白名单、TASL 署名与 AI 音乐陷阱的判据依据）、SCORE-008 常见事故案例库（许可事故的复盘入口）。检索入口：library/bgm-kb/_INDEX.md
