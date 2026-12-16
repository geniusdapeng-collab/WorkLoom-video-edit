# WorkLoom Video Edit

进入项目先读根目录 AGENTS.md 和 AGENTS.repo.md。首次配置或启动本地 Edit 时，运行 `node scripts/tools/edit-character-start.mjs --status`。状态为 new 时自动使用项目技能 `/edit-character`，向用户提供使用内置李大鹏或建立本人档案的选择。未选择时保留默认人物并继续启动。只启动项目无需上传资料、申请密钥或付费。状态为 skipped 或 local 时沿用已有选择。直接收到档案需求时随时使用该技能。
