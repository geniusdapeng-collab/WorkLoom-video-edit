/** Edit's shipped Live2D models. Keep the managed upstream snapshot byte-for-byte
 * intact. Only the two reviewed broken upstream files qualify for conversion. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const shizuku = "shizuku/shizuku.model.json";
const missing = "shizuku/motions/idle/idle_03.mtn";
const legacyModel = "488c8350e4daee4dc7aefef03bafede682b4384a4a42a4f706bc3c3655f64b4a";
const legacyMessage = "b03769c810512f4ed119bdb5130ab3a590169009434bf937757eb19ab1f7f42d";
const sha = data => createHash("sha256").update(data).digest("hex");
function required(test, path) {
  if (!test) throw new Error("LIVE2D_ASSET_INVALID: " + path);
}

function checkedFile(root, path) {
  required(typeof path === "string" && path.split("/").every(part => /^[\w-][\w.-]*$/u.test(part)), path);
  const file = join(root, path);
  required(lstatSync(file).isFile() && realpathSync(file) === file, path);
  const bytes = readFileSync(file);
  required(bytes.length > 0, path);
  return bytes;
}

export function assertPngBytes(bytes, path) {
  required(bytes.length > 45 && bytes.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452"
    && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
    && bytes.subarray(-12).toString("hex") === "0000000049454e44ae426082", path);
}

function validate(root, path) {
  const bytes = checkedFile(root, path);
  if (/\.png$/iu.test(path)) assertPngBytes(bytes, path);
  else if (/\.mtn$/iu.test(path)) {
    required(/^\uFEFF?# Live2D Animator Motion Data\r?\n\$fps=[1-9]\d*\r?\nPARAM_/u.test(bytes.toString()), path);
  } else if (/\.moc3?$/iu.test(path)) {
    required(bytes.length > 32 && bytes.toString("ascii", 0, path.endsWith("3") ? 4 : 3)
      === (path.endsWith("3") ? "MOC3" : "moc"), path);
  } else if (/\.json$/iu.test(path)) {
    const data = JSON.parse(bytes.toString().replace(/^\uFEFF/u, ""));
    required(data && typeof data === "object" && Object.keys(data).length, path);
    if (path.endsWith(".motion3.json")) required(data.Meta?.Duration > 0 && data.Curves?.length > 0, path);
  } else if (/\.mp3$/iu.test(path)) {
    required(bytes.toString("ascii", 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0), path);
  } else throw new Error("LIVE2D_ASSET_TYPE: " + path);
}

function checkModel(root, path, model) {
  const directory = path.slice(0, path.lastIndexOf("/") + 1);
  const modern = path.endsWith(".model3.json");
  const m = modern ? model?.FileReferences : model;
  required(m && typeof m === "object", path);
  const textures = modern ? m.Textures : m.textures;
  const expressions = modern ? m.Expressions : m.expressions;
  required(Array.isArray(textures) && textures.length > 0
    && Array.isArray(expressions) && expressions.every(entry => entry && typeof entry === "object"), path);
  const motions = modern ? m.Motions : m.motions;
  required(motions && typeof motions === "object"
    && Object.values(motions).every(group => Array.isArray(group) && group.every(entry => entry && typeof entry === "object")), path);
  const files = modern
    ? [m.Moc, ...m.Textures, m.Physics, m.Pose, m.DisplayInfo, ...m.Expressions.map(e => e.File)]
    : [m.model, ...m.textures, m.physics, m.pose, ...m.expressions.map(e => e.file)];
  for (const group of modern ? ["Idle", "TapBody"] : ["idle", "tap_body"]) {
    required(Array.isArray(motions[group]) && motions[group].length, path + "/" + group);
  }
  for (const motion of Object.values(motions).flat()) {
    files.push(modern ? motion.File : motion.file);
    const sound = modern ? motion.Sound : motion.sound;
    if (sound !== undefined) files.push(sound);
  }
  for (const file of files) {
    required(typeof file === "string", path);
    validate(root, directory + file);
  }
}

/** Verify every local model reference, including optional expressions and sound.
 * No network fallback. Unrecognized damage stops the build, even on unused MTN. */
export function live2dInventory(directory) {
  const root = realpathSync(directory);
  const original = checkedFile(root, shizuku);
  const data = JSON.parse(original);
  const legacy = sha(original) === legacyModel;
  if (legacy) {
    // The snapshot declares four motion groups absent from this distribution.
    // The six real clips are silent. Do not fabricate equivalent gestures or voices.
    data.motions = { idle: data.motions.idle, tap_body: data.motions.tap_body.map(({ file }) => ({ file })) };
  }
  const model = legacy ? Buffer.from(JSON.stringify(data, null, 2) + "\n") : original;
  let excluded = false;
  const models = [];
  const digests = [];
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      const path = relative(root, file).split(sep).join("/");
      required(entry.isDirectory() || entry.isFile(), path);
      if (entry.isDirectory()) scan(file);
      else if (path === missing && sha(checkedFile(root, path)) === legacyMessage) excluded = true;
      else {
        digests.push([path, sha(path === shizuku ? model : checkedFile(root, path))]);
        if (/\.model3?\.json$/iu.test(path)) {
          checkModel(root, path, path === shizuku ? data : JSON.parse(checkedFile(root, path)));
          models.push(path);
        } else if (/\.(png|mtn)$/iu.test(path)) validate(root, path);
      }
    }
  }
  scan(root);
  required(models.includes("mao/Mao.model3.json") && models.includes(shizuku), root);
  return { root, model, original, excluded, models, digest: sha(JSON.stringify(digests.sort())) };
}

// Only mutate copies made by Vite or the desktop packer. A stale, tampered,
// symlinked or aliased copy cannot silently replace the managed input.
export function stageLive2d(source, output) {
  const root = realpathSync(output);
  required(root !== source.root && !lstatSync(output).isSymbolicLink(), output);
  const staged = live2dInventory(root);
  required(staged.digest === source.digest, output);
  if (!staged.original.equals(source.model)) {
    const path = join(root, shizuku);
    const temporary = path + "." + randomUUID();
    writeFileSync(temporary, source.model, { flag: "wx" });
    renameSync(temporary, path);
  }
  if (staged.excluded) unlinkSync(join(root, missing));
  const result = live2dInventory(root);
  required(!result.excluded && result.digest === source.digest && result.original.equals(source.model), output);
}

export function live2dAssets() {
  let source;
  function installMiddleware(server) {
    server.middlewares.use((request, response, next) => {
      let path;
      try {
        path = decodeURIComponent(new URL(request.url, "http://localhost").pathname).replace(/^\/public\//u, "/");
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (path === "/live2d/" + missing && (source.excluded || !existsSync(join(source.root, missing)))) {
        response.writeHead(404).end();
      } else if (path === "/live2d/" + shizuku) {
        response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        response.end(request.method === "HEAD" ? undefined : source.model);
      } else next();
    });
  }
  return {
    name: "edit-local-model-assets",
    configResolved(config) {
      source = live2dInventory(join(config.publicDir, "live2d"));
    },
    configureServer: installMiddleware,
    configurePreviewServer: installMiddleware,
    writeBundle({ dir }) {
      if (!dir) throw new Error("LIVE2D_OUTPUT_REQUIRED");
      stageLive2d(source, join(dir, "live2d"));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runtime = process.argv[2];
  if (!runtime) throw new Error("用法：node scripts/live2d-runtime.mjs <runtime>");
  const source = live2dInventory(resolve(dirname(fileURLToPath(import.meta.url)), "../apps/web/public/live2d"));
  for (const copy of ["public", "dist"]) {
    const dir = resolve(runtime, "apps/web", copy, "live2d");
    if (!existsSync(dir)) throw new Error("LIVE2D_OUTPUT_MISSING: " + copy);
    stageLive2d(source, dir);
  }
}
