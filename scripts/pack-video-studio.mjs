/** The installed Studio runs the pinned vendor entry and recompiles cards
 * for verification. Never copy the vendor checkout, its state or user media. */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyRuntimeSources } from "./pack-workspace-modules.mjs";

const vendor = "vendor/supermickey";
const system = vendor + "/hyperreality-system";
const camera = system + "/skills/hollywood-cinematography";
const cards = system + "/skills/好莱坞工业电影技能工厂/技能系列/镜头级专项";
const marketing = system + "/skills/social-marketing";
const compiler = vendor + "/scripts/compile-skills.js";
function regular(root, ref) {
  const file = join(root, ref);
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error("STUDIO_SOURCE_INVALID: " + ref);
  return file;
}

function directoryEntries(root, directory) {
  const file = join(root, directory);
  if (!lstatSync(file).isDirectory() || realpathSync(file) !== file) throw new Error("STUDIO_SOURCE_INVALID: " + directory);
  return readdirSync(file, { withFileTypes: true });
}

function codeFiles(root, directory) {
  const paths = [];
  for (const item of directoryEntries(root, directory)) {
    const name = item.name;
    if (name.startsWith(".") || /^(?:tests?|fixtures?|__tests__|node_modules|cache|output|logs?|dist)$/u.test(name)) continue;
    const relative = directory + "/" + name;
    if (item.isSymbolicLink()) throw new Error("STUDIO_SOURCE_LINK: " + relative);
    if (item.isDirectory()) paths.push(...codeFiles(root, relative));
    else if (item.isFile() && !/\.(?:test|spec)\./u.test(name) && /\.m?js$/u.test(name)) paths.push(relative);
  }
  return paths;
}

function sourceCards(root, directory, indexPath) {
  const names = directoryEntries(root, directory).map(item => item.name).filter(name => name.endsWith(".md")).sort();
  const index = JSON.parse(readFileSync(regular(root, indexPath), "utf8"));
  const files = index.skills.map(row => row.file).sort();
  if (!names.length || names.length !== index.count || names.length !== files.length
    || names.some((name, i) => name !== files[i])) throw new Error("STUDIO_CARD_SET_MISMATCH: " + directory);
  return names.map(name => directory + "/" + name);
}

function sources(root) {
  const paths = [
    ...["LICENSE", "VERSION", "package.json", "index.js"].map(file => system + "/" + file),
    ...["config", "core", "engines", "infrastructure", "systems", "shields", "utils", "skills/hollywood-cinematography",
      "skills/creative-theme-generator", "skills/marketing-brief", "skills/social-marketing"]
      .flatMap(dir => codeFiles(root, system + "/" + dir)),
    ...codeFiles(root, vendor + "/systems"), vendor + "/systems/package.json",
    ...["package.json", "confirmation-crypto.js", "confirmation-waiter.js", "run-coordinator.js",
      "prompt-guardian.js", "render-submitter-core.js"].map(file => vendor + "/scripts/" + file),
    ...["commercial", "documentary", "dramatic", "educational", "lifelog"]
      .map(id => system + "/engines/script-engine/templates/" + id + "-template.json"),
    marketing + "/skills-index.json", ...sourceCards(root, marketing + "/skills", marketing + "/skills-index.json"),
    compiler, camera + "/skills-compiled.json", camera + "/skills-index.json", camera + "/taxonomy.json",
  ];
  if (existsSync(join(root, camera, "skills-quarantine.json"))) paths.push(camera + "/skills-quarantine.json");
  // Retain the original Chinese filenames. The source cards are the inputs of
  // verifiedCinematicRegistry, even when both compiled views already exist.
  const inputs = sourceCards(root, cards, camera + "/skills-index.json");
  paths.push(...inputs);
  for (const ref of paths) regular(root, ref);
  return { paths, count: inputs.length };
}

export function packVideoStudio(root, destination) {
  const base = realpathSync(root);
  const { paths, count } = sources(base);
  const copied = copyRuntimeSources(base, destination, paths);
  if (copied.length !== paths.length) throw new Error("STUDIO_COPY_INCOMPLETE");
  for (const ref of paths) {
    const file = join(destination, ref);
    if (!lstatSync(file).isFile() || !readFileSync(file).equals(readFileSync(join(base, ref))))
      throw new Error("STUDIO_COPY_MISMATCH: " + ref);
  }
  // Never forward release keys, NODE_OPTIONS or workstation credentials.
  execFileSync(process.execPath, [compiler, "--check"], {
    cwd: destination, timeout: 30_000, stdio: "pipe",
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT },
  });
  return { files: paths.length, cards: count };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error("缺少视频制作运行时目标目录");
  const result = packVideoStudio(resolve(import.meta.dirname, ".."), resolve(process.argv[2]));
  console.log("Studio 运行时校验通过，" + result.files + " 个文件，含 " + result.cards + " 张原始摄影技能卡");
}
