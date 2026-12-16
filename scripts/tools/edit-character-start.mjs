/** Local onboarding. Never consume the host's stdin when run by an agent, CI or a package installer. */
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { activeCharacterRoot, characterBundles, characterHome } from "./edit-character-root.mjs";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const home = characterHome(root);
const skipPath = join(home, "skip");
const skill = ".agents/skills/edit-character/SKILL.md";
const read = file => readFileSync(file, "utf8");
function status() {
  const effective = activeCharacterRoot(join(root, "bundles"), root);
  const registry = JSON.parse(read(join(effective, "ai-video/library/characters/registry.json")));
  const lead = registry.models.find(actor => actor.id === registry.defaultModel && actor.ordinal === 1);
  if (!lead || !lead.name || /[\u0000-\u001F\u007F]/u.test(lead.name)) throw new Error("EDIT_CHARACTER_DEFAULT_INVALID");
  const skipped = lstatSync(skipPath, { throwIfNoEntry: false })?.isFile();
  const state = effective === characterBundles(root) ? "local" : process.env.BUNDLES_ROOT ? "deployment" : skipped ? "skipped" : "new";
  return { state, defaultId: lead.id, defaultName: lead.name, skill, effective, local: characterBundles(root) };
}
function skip() {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  if (!stat.isDirectory() || realpathSync(home) !== home ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw new Error("EDIT_CHARACTER_HOME_UNSAFE");
  try { writeFileSync(skipPath, "skip\n", { mode: 0o600, flag: "wx" }); }
  catch (e) {
    if (e.code !== "EEXIST" || !lstatSync(skipPath).isFile()) throw e;
  }
}
function guide() {
  const body = read(join(root, skill));
  if (!body.includes("name: edit-character")) throw new Error("EDIT_CHARACTER_SKILL_INVALID");
  console.log("在 Codex 输入 $edit-character 或在 Claude Code 输入 /edit-character，再附上自述与同一造型的照片。");
  console.log("例如「帮我建人物档案，只存本机。已有同名人物时先给我看原档案」。");
  console.log(body);
}
export async function characterStart(args) {
  const [mode = "--status", ...rest] = args;
  if (rest.length || !["--status", "--skip", "--guide", "--first-run", "--notice"].includes(mode))
    throw new Error("请使用 --status、--skip、--guide、--first-run 或 --notice");
  if (mode === "--guide") return guide();
  if (mode === "--skip") { status(); skip(); }
  if (mode === "--status" || mode === "--skip") return console.log(JSON.stringify(status()));
  if (process.env.CI) return;
  const info = status();
  if (info.state !== "new") return;
  console.log("\nEdit 人物档案 · 可以先用" + info.defaultName + "，也可以创建自己的角色。默认只存本机。");
  console.log("Codex $edit-character   Claude Code /edit-character   使用指南 node scripts/tools/edit-character-start.mjs --guide");
  if (mode === "--notice" || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("本次直接继续。AI 终端首次配置请读取 " + skill + "。跳过引导可运行 node scripts/tools/edit-character-start.mjs --skip");
    return;
  }
  const ui = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await ui.question("回车跳过并记住选择，按 1 查看建档指引。12 秒无输入将继续启动  ",
      { signal: AbortSignal.timeout(12000) });
    if (!answer.trim()) { skip(); console.log("已跳过。以后仍可直接启用人物档案技能。"); }
    else if (answer.trim() === "1") guide();
    else console.log("保留原有设置，继续启动。");
  } catch (e) {
    if (e.name !== "AbortError") throw e;
    console.log("本次按默认配置继续。");
  } finally { ui.close(); }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await characterStart(process.argv.slice(2)); }
  catch (e) { console.error("Edit 人物引导失败", e.message); process.exitCode = 1; }
}
