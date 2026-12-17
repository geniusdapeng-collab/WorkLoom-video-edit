#!/usr/bin/env node
/** Offline selectors only. The host rechecks every digest, source, index and restriction. */
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
async function bytes(file) {
  check(typeof file === "string" && path.isAbsolute(file) && await realpath(file) === file, "只接受实际绝对路径");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    check(stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024, "文件类型或长度不符");
    const data = await handle.readFile();
    check(data.length === stat.size, "读取期间文件已变化");
    return data;
  } finally { await handle.close(); }
}
async function indexHash(file) {
  try { await lstat(file); }
  catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  return digest(await bytes(file));
}

async function main() {
  const { values: flags } = parseArgs({
    options: Object.fromEntries(["g1", "archive-root", "research-root", "selection", "output"].map(name => [name, { type: "string" }])),
  });
  const g1 = await bytes(flags.g1), original = JSON.parse(g1), facts = original.facts;
  const selected = JSON.parse(await bytes(flags.selection));
  check(selected && Object.keys(selected).every(k => ["passages", "archives", "editorial"].includes(k)), "只允许原文选择、档案 ID 和编导提案");
  const rows = selected.passages ?? [], ids = selected.archives ?? [];
  check(Array.isArray(rows) && Array.isArray(ids) && rows.length + ids.length > 0 && rows.length <= 8 && ids.length <= 8
    && new Set(ids).size === ids.length && (!ids.length || ids[0] === original.requestedMetadata?.brief?.productId), "选择为空、过多、重复或首档案与 Brief 不符");
  const passages = [], archives = [];
  check(Number.isSafeInteger(facts.scope.attempt) && facts.scope.attempt > 0, "申请轮次不符");
  for (const row of rows) {
    const { sourceId, quote } = row;
    check(Object.keys(row).every(k => ["sourceId", "quote", "start"].includes(k))
      && /^SRC-[a-f0-9]{24}$/.test(sourceId) && typeof quote === "string" && quote.trim() && quote.length <= 3000, "选文格式不符");
    const source = facts.sources.find(item => item.sourceId === sourceId);
    const ref = "stages/preproduction/attempt-" + facts.scope.attempt + ".marketing-sources/" + sourceId + ".txt";
    check(source?.textRef === ref, "本轮未归档此来源");
    const data = await bytes(path.join(flags["archive-root"], ref));
    check(digest(data) === source.textSha256, "来源摘要不符");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    const start = row.start ?? text.indexOf(quote), end = start + quote.length;
    check(Number.isSafeInteger(start) && start >= 0 && text.slice(start, end) === quote
      && (row.start !== undefined || start === text.lastIndexOf(quote)), "未找到唯一连续原文，重复时提供 start");
    passages.push({ sourceId, textSha256: source.textSha256, start, end, quoteSha256: digest(quote) });
  }
  const { editorial } = selected;
  if (editorial !== undefined) {
    check(Array.isArray(editorial) && editorial.length >= 1 && editorial.length <= 8, "编导提案应有 1 至 8 条");
    const validText = (value, limit) => typeof value === "string" && value.trim() && value.length <= limit;
    for (const item of editorial) {
      check(item && typeof item === "object" && !Array.isArray(item)
        && Object.keys(item).every(key => ["purpose", "treatment", "line", "sourceId"].includes(key))
        && validText(item.purpose, 500) && validText(item.treatment, 900)
        && (item.line === undefined || validText(item.line, 240))
        && (item.sourceId === undefined || typeof item.sourceId === "string" && passages.some(p => p.sourceId === item.sourceId)),
      "编导提案字段、长度或来源不符");
    }
  }
  for (const id of ids) {
    check(typeof id === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u.test(id), "档案 ID 格式不符");
    const dir = path.join(flags["research-root"], id);
    const profile = await bytes(path.join(dir, "profile.json"));
    check(JSON.parse(profile).id === id, "档案身份不符");
    archives.push({ id, profileSha256: digest(profile), sourcesSha256: await indexHash(path.join(dir, "sources.json")),
      importSha256: await indexHash(path.join(dir, "research-import.json")) });
  }
  const data = JSON.stringify({ schemaVersion: "workloom.marketing-context/v1", scope: facts.scope,
    g1ContentSha256: digest(g1), passages, archives, editorial }, null, 2) + "\n";
  const file = flags.output;
  check(file && path.resolve(file) === file && await realpath(path.dirname(file)) === path.dirname(file), "目标目录需为已存在的规范绝对路径");
  await writeFile(file, data, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ file, sha256: digest(data), passages: passages.length, archives: archives.length, editorial: editorial?.length }));
}
main().catch(error => {
  console.error("生成复审资料清单失败", error.message);
  process.exitCode = 1;
});
