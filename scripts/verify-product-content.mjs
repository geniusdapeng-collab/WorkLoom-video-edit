#!/usr/bin/env node
/** 服务端版产品内容门禁：只核验产品身份、服务端入口、默认 Bundle 与随包资产。 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();
let repositoryRoot = root;
try {
  repositoryRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim();
} catch {
  // 非 Git 制品校验继续以当前目录为根；缺失清单会给出明确错误。
}
const bundlesRoot = path.join(root, "bundles");
const errors = [];
const envExample = path.join(root, ".env.example");
const envText = fs.existsSync(envExample) ? fs.readFileSync(envExample, "utf8") : "";
const activeSeedScripts = envText.match(/^DESKTOP_SEED_SCRIPT=(.+)$/m)?.[1] ?? "";
const productManifestPath = path.join(repositoryRoot, "product.manifest.json");

function requiredJson(file, label) {
  if (!fs.existsSync(file)) {
    errors.push(`缺少${label}：${path.relative(root, file)}`);
    return null;
  }
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { errors.push(`${label}不是合法 JSON：${path.relative(root, file)}`); return null; }
}

const product = requiredJson(productManifestPath, "产品清单");
if (product) {
  if (product.schemaVersion !== "workloom.product/v1") errors.push("产品清单 schemaVersion 必须为 workloom.product/v1");
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(product.productId ?? "")) errors.push("产品标识格式不正确");
  if (!/^[\w.-]+\/[\w.-]+$/.test(product.repository ?? "")) errors.push("产品清单 repository 格式不正确");
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(product.demoWorkspaceSlug ?? "")) errors.push("演示工作区标识格式不正确");
  if (!/^[A-Z][A-Z0-9-]{1,31}$/.test(product.demoMemberNo ?? "")) errors.push("演示成员编号格式不正确");
  // 本仓只交付服务端与 Agent CLI/API；客户端入口与桌面打包不再属于产品清单。
  for (const key of ["clients", "desktop"]) {
    if (Object.hasOwn(product, key)) errors.push(`服务端版产品清单不得声明 ${key}`);
  }
  if (Object.hasOwn(product.release ?? {}, "website")) errors.push("服务端版产品清单不得声明 website");
  if (!fs.existsSync(path.join(root, "apps/server/package.json"))) errors.push("缺少服务端入口：apps/server");
  const packageJson = requiredJson(path.join(root, "package.json"), "根 package.json");
  if (packageJson && packageJson.name !== product.packageName) errors.push("产品清单 packageName 与根 package.json 不一致");
  const defaultBundle = path.join(bundlesRoot, product.defaultBundle ?? "", "bundle.json");
  if (!fs.existsSync(defaultBundle)) errors.push(`默认行业包不存在：${product.defaultBundle ?? "未配置"}`);
}

function collectStrings(value, result = []) {
  if (typeof value === "string") result.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, result));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => collectStrings(item, result));
  return result;
}

for (const entry of fs.readdirSync(bundlesRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const bundleDir = path.join(bundlesRoot, entry.name);
  const manifestPath = path.join(bundleDir, "bundle.json");
  if (!fs.existsSync(manifestPath)) continue;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const provided = collectStrings(manifest.workloom?.provides ?? {});
  for (const relativePath of provided) {
    const absolutePath = path.resolve(bundleDir, relativePath);
    if (!absolutePath.startsWith(`${bundleDir}${path.sep}`) || !fs.existsSync(absolutePath)) {
      errors.push(`${entry.name}: bundle.json 声明的资产不存在：${relativePath}`);
    }
  }

  if (entry.name === "ai-pm" && activeSeedScripts.includes("seed-aipm")) {
    const presets = manifest.workloom?.provides?.presets ?? [];
    const skills = manifest.workloom?.provides?.skills ?? [];
    if (presets.length !== 14) errors.push(`ai-pm: 数字员工应为 14，实际为 ${presets.length}`);
    if (skills.length !== 20) errors.push(`ai-pm: 技能应为 20，实际为 ${skills.length}`);
  }
}

if (fs.existsSync(envExample)) {
  const match = envText.match(/^DESKTOP_SEED_SCRIPT=(.+)$/m);
  for (const seed of (match?.[1] ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
    if (!fs.existsSync(path.join(root, seed))) errors.push(`种子脚本不存在：${seed}`);
  }
  const primarySeed = (match?.[1] ?? "").split(",")[0]?.trim();
  if (primarySeed && fs.existsSync(path.join(root, primarySeed))) {
    const seedSource = fs.readFileSync(path.join(root, primarySeed), "utf8");
    if (!seedSource.includes("bundle_id") || !seedSource.includes("is_example")) {
      errors.push(`主种子必须同时写入 bundle_id 与 is_example：${primarySeed}`);
    }
  }
}

if (errors.length) {
  console.error(["产品内容完整性检查失败：", ...errors.map((error) => `- ${error}`)].join("\n"));
  process.exit(1);
}

console.log("产品内容完整性检查通过：服务端入口、产品身份、默认 Bundle、随包资产与种子一致。");
