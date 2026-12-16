/** Edit character library CLI. No network, Git side effects, or model calls. */
import { readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { builtins, idOf, json, readInput, requireValue, switchDefault, updateProfile, type Model } from "./lib/edit-character-profile.mjs";
import { exists, indexDocs, inspect, transaction, workspace, type Catalog, type Changes } from "./lib/edit-character-store.mjs";

const usage = [
  "node --import tsx scripts/tools/edit-character.mts <command> [--repo]",
  "list | show <id> | verify",
  "create --input <json> [--default]",
  "update <id> --input <json> [--default] | update <id> --default",
  "delete <id> --confirm <id>",
  "默认仅存到当前检出的私有目录。--repo 仅准备仓库文件，不提交或上传。--default 只对私有目录生效。",
].join("\n");

function remove(base: string, catalog: Catalog, model: Model, changes: Changes) {
  requireValue(!builtins.has(model.id), "内置人物下架须独立迁移已绑定的项目、文档和回归测试");
  requireValue(model.id !== catalog.registry.defaultModel, "请先设定其他默认人物");
  const prefix = model.archive + "/";
  const profile = catalog.profiles.get(model.id)!;
  const files = ["profile.json", ...profile.portraitSets.flatMap(set => [
    "portrait-sets/v" + set.version + ".json", "provenance/v" + set.version + ".json", ...Object.values(set.files ?? {}),
  ])];
  const known = new Set(files);
  const actual = readdirSync(join(base, model.archive), { recursive: true, withFileTypes: true });
  for (const item of actual) {
    if (item.isDirectory()) continue;
    const file = join(item.parentPath, item.name);
    requireValue(item.isFile() && files.some(name => join(base, model.archive, name) === file),
      "档案中包含独立账本或其他文件，需先迁移留档");
  }
  requireValue(known.size === files.length, "删除范围存在重复文件");
  for (const name of files) changes.set(prefix + name, null);
  catalog.registry.models = catalog.registry.models.filter(row => row !== model);
}

function summary(catalog: Catalog) {
  const { profiles, registry, digest } = catalog;
  const models = registry.models.map(({ id, name, ordinal, aliases, archive }) => {
    const profile = profiles.get(id)!;
    const set = profile.portraitSets.find(item => item.active)!;
    return { id, name, ordinal, aliases, archive, kind: profile.kind, version: set.version, angles: set.angles,
      wardrobeId: profile.activeWardrobeId, expiresAt: profile.authorization?.expiresAt };
  });
  return { defaultModel: registry.defaultModel, models, digest };
}

export function runCharacter(args: string[], repo = resolve(import.meta.dirname, "../..")) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true, options: {
      repo: { type: "boolean" }, default: { type: "boolean" }, input: { type: "string" },
      confirm: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return { usage };
  const opts = tokens.filter(token => token.kind === "option").map(token => token.name);
  requireValue(new Set(opts).size === opts.length, "同一选项不可重复");
  const [command, selector] = positionals;
  const scoped = ["show", "update", "delete"].includes(command ?? "");
  requireValue(positionals.length === (scoped ? 2 : 1) && ["list", "show", "verify", "create", "update", "delete"].includes(command ?? ""), usage);
  const id = scoped ? idOf(selector) : undefined;
  const repoMode = values.repo === true;
  const editing = command === "create" || command === "update";
  requireValue(!values.default || (editing && !repoMode), "--default 仅供本地创建、更新使用");
  requireValue(editing || values.input === undefined, "此命令不接受 --input");
  requireValue(command === "delete" ? values.confirm === id : values.confirm === undefined, "删除须 --confirm 与 ID 完全一致");
  const { home, base } = workspace(repo, repoMode);
  if (!editing && command !== "delete") {
    const catalog = inspect(base);
    requireValue(!id || catalog.profiles.has(id), "未找到人物 ID");
    return { ok: true, mode: repoMode ? "repo" : base === home ? "local" : "builtin", bundlesRoot: join(base, "bundles"),
      ...summary(catalog), ...(id ? { profile: catalog.profiles.get(id) } : {}) };
  }
  requireValue(!editing || values.input || (command === "update" && values.default), usage);
  const input = values.input ? readInput(values.input) : undefined;
  if (repoMode && editing) requireValue(input?.publishConsent === true, "写入仓库必须确认发布许可 publishConsent:true");
  const saved = transaction(repo, repoMode, (source, catalog, changes) => {
    const { profiles, registry } = catalog;
    const existing = registry.models.find(row => row.id === (id ?? input?.id));
    if (command === "create") requireValue(!existing, "已有同 ID 人物，请改用 update");
    else requireValue(existing, "未找到人物 ID");
    if (command === "delete") {
      remove(source, catalog, existing!, changes);
    } else {
      let target = existing;
      const modified = new Set<Model>();
      if (input) {
        if (repoMode && existing) requireValue(!builtins.has(existing.id), "内置人物仓库更新须单独迁移固定档案与回归");
        const { model, profile, writes } = updateProfile(input, dirname(resolve(values.input!)), registry,
          existing ? { model: existing, profile: profiles.get(existing.id)! } : undefined);
        if (!existing) {
          requireValue(!exists(join(source, model.archive, "profile.json")), "角色目录已存在其他档案");
          registry.models.push(model);
        }
        profiles.set(model.id, profile);
        modified.add(model);
        target = model;
        for (const [name, bytes] of writes) {
          requireValue(!exists(join(source, model.archive, name)), "图片版本文件已存在，拒绝覆盖");
          changes.set(model.archive + "/" + name, bytes);
        }
      }
      if (values.default) for (const model of switchDefault(registry, profiles, target!)) modified.add(model);
      for (const model of modified) changes.set(model.archive + "/profile.json", json(profiles.get(model.id)!));
    }
    if (repoMode) indexDocs(source, registry, changes);
  });
  return { ok: true, mode: repoMode ? "repo" : "local", bundlesRoot: join(repoMode ? repo : home, "bundles"),
    ...summary(saved.result), changedFiles: saved.changedFiles, backup: saved.backup, uploaded: false };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(JSON.stringify(runCharacter(process.argv.slice(2)), null, 2) + "\n");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = code === "EEXIST" ? "档案已有写入操作，核对锁和上次结果后再试" : error instanceof SyntaxError
      ? "JSON 格式不正确" : code ? "检查文件、权限和行业包状态 (" + code + ")" : (error as Error).message;
    process.stderr.write("EDIT_CHARACTER_FAILED " + message + "\n");
    process.exitCode = 1;
  }
}
