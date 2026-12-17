/** Import only a trusted project-scoped export. No authentication, network or live media-store access. */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { SceneArchiveError, sceneCheck } from "../../packages/video-studio/src/scene-image.js";
import { importedSceneMedia } from "../../packages/video-studio/src/scene-media.js";

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    root: { type: "string" }, export: { type: "string" }, sha256: { type: "string" },
    tag: { type: "string", multiple: true }, asset: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) console.log("scene-media list|import --root <私有目录> --export <受信导出目录> --sha256 <导出摘要> [--tag <精确标签>] [--asset <导入的资产编号>]");
  else {
    sceneCheck(positionals.length === 1 && values.root && values.export && values.sha256
      && ((positionals[0] === "list" && values.asset === undefined) || (positionals[0] === "import" && values.asset)),
    "SCENE_ARGUMENT_INVALID");
    console.log(JSON.stringify(importedSceneMedia({ root: resolve(values.root), exportDir: resolve(values.export),
      catalogSha256: values.sha256, requiredTags: values.tag ?? [], assetId: values.asset }), null, 2));
  }
} catch (error) {
  console.error(error instanceof SceneArchiveError ? error.code : "SCENE_MEDIA_IO_OR_ARGUMENT_INVALID");
  process.exitCode = 1;
}
