/** A single production process may wait for a private operator selection at G6.
 * The directory is exclusive to this run. No HTTP client can supply its path or approval. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { SceneManifestPin } from "./scene-archive.js";
import { privateFile, SceneArchiveError, sceneCheck, sceneHash } from "./scene-image.js";

export function sceneInbox(env: NodeJS.ProcessEnv): string | undefined {
  const root = env.HR_SCENE_ARCHIVE_INBOX?.trim();
  if (root === undefined) return undefined;
  sceneCheck(env.HR_SCENE_ARCHIVE_MANIFEST === undefined && env.HR_SCENE_ARCHIVE_SHA256 === undefined
    && isAbsolute(root), "SCENE_INBOX_CONFIG_INVALID");
  try {
    const stat = statSync(root);
    sceneCheck(realpathSync(root) === root && stat.isDirectory() && (process.platform === "win32"
      || (!(stat.mode & 0o077) && stat.uid === process.getuid?.())), "SCENE_INBOX_INVALID");
  } catch { throw new SceneArchiveError("SCENE_INBOX_INVALID"); }
  return root;
}
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const approval = z.strictObject({ revision: z.number().int().positive(), sha256: hash, requestSha256: hash });

export function approvedSceneManifest(root: string, expected?: string): SceneManifestPin {
  const actual = sceneHash(privateFile(root, "request.json", 4 * 1024 * 1024));
  let raw: unknown;
  try { raw = JSON.parse(privateFile(root, "approved.json", 4096).toString("utf8")); }
  catch { throw new SceneArchiveError("SCENE_APPROVAL_INVALID"); }
  const record = approval.safeParse(raw);
  sceneCheck(record.success && record.data.requestSha256 === actual
    && (!expected || actual === expected), "SCENE_APPROVAL_MISMATCH");
  const name = `scene-v${record.data.revision}.json`;
  const bytes = privateFile(root, name, 4 * 1024 * 1024);
  let locked: unknown;
  try { locked = JSON.parse(bytes.toString("utf8")); }
  catch { throw new SceneArchiveError("SCENE_APPROVAL_INVALID"); }
  sceneCheck(sceneHash(bytes) === record.data.sha256 && z.object({ revision: z.literal(record.data.revision),
    requestSha256: z.literal(actual) }).safeParse(locked).success, "SCENE_APPROVAL_MISMATCH");
  return { path: join(root, name), sha256: record.data.sha256 };
}

type Request = {
  tenantId: string; workspaceId: string; projectId: string; aspectRatio: string; modelId: string;
  shots: ReadonlyArray<Record<string, unknown>>;
};
/** A batch is an explicit local instruction to look up specific public terms or prepare
 * imagegen requests. It cannot approve a scene or supply executable paths or credentials. */
function ipeService(root: string, requestSha256: string, deadline: number, aborted: () => boolean) {
  const present = (name: string) => existsSync(join(root, name));
  const batch = "ipe-batch.json", start = "ipe-service-start.json", failed = "ipe-service-failed.json";
  const result = "ipe-batch-result.json";
  let attempted = false;
  let child: ChildProcess | undefined;
  let monitor: NodeJS.Timeout | undefined;
  let validateResult: (() => void) | undefined;

  function write(name: string, value: unknown) {
    sceneCheck(sceneInbox({ HR_SCENE_ARCHIVE_INBOX: root }) === root, "SCENE_INBOX_INVALID");
    writeFileSync(join(root, name), JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  }
  function failure(code: string) {
    try { write(failed, { code }); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") process.emitWarning("IPE_SERVICE_RECEIPT_UNWRITABLE");
    }
  }
  function release() {
    clearInterval(monitor);
    process.off("exit", stop);
    child = undefined;
  }
  function checkPublication() {
    try {
      sceneCheck(validateResult, "IPE_SERVICE_RESULT_INVALID");
      validateResult();
    } catch { failure("IPE_SERVICE_RESULT_INVALID"); }
  }
  function stop() {
    if (!child) return;
    const running = child;
    const published = present(result);
    release();
    // The batch commits its final receipt before Node emits 'close'. A subsequent G6
    // cancellation still stops the process, but must not invalidate committed work.
    if (!published) failure("IPE_SERVICE_STOPPED");
    // On POSIX the detached group includes any curl and FFmpeg processes as well.
    if (running.pid && running.exitCode === null && running.signalCode === null) {
      try { process.kill(-running.pid, "SIGKILL"); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH" && !running.kill("SIGKILL")) {
          process.emitWarning("IPE_SERVICE_STOP_FAILED");
        }
      }
    }
    if (published) {
      if (running.signalCode !== null || (running.exitCode !== null && running.exitCode !== 0)) {
        failure("IPE_SERVICE_BATCH_FAILED");
      } else checkPublication();
    }
  }
  function poll() {
    if (attempted || !present(batch)) return;
    attempted = true;
    try {
      if ([start, failed, result, "ipe-batch-claim.json"].some(present)) return;
      sceneCheck(process.platform !== "win32" && sceneInbox(process.env) === root, "IPE_SERVICE_UNAVAILABLE");
      const bytes = privateFile(root, batch, 262144);
      const batchSha256 = sceneHash(bytes);
      const inventory = z.string().regex(/^inventory(?:-[A-Za-z0-9_-]{1,100})?\.json$/);
      const plan = z.object({ requestSha256: z.literal(requestSha256), inventory: inventory.optional(), inventorySha256: hash,
        items: z.array(z.object({ demandId: hash })).min(1).max(20) }).parse(JSON.parse(bytes.toString("utf8")));
      const unchanged = () => sceneInbox(process.env) === root && process.env.HR_SCENE_IPE_AUTO === "1"
        && sceneHash(privateFile(root, "request.json", 4 * 1024 * 1024)) === requestSha256
        && sceneHash(privateFile(root, batch, 262144)) === batchSha256;
      const cancelled = () => Date.now() >= deadline || aborted() || present("approved.json") || present(failed);
      validateResult = () => {
        const read = (name: string): unknown => JSON.parse(privateFile(root, name, 262144).toString("utf8"));
        const binding = { requestSha256: z.literal(requestSha256), batchSha256: z.literal(batchSha256) };
        z.object(binding).parse(read(start));
        z.object({ batchSha256: binding.batchSha256 }).parse(read("ipe-batch-claim.json"));
        const receipt = z.object({ ...binding, inventory, inventorySha256: hash,
          results: z.array(z.object({ demandId: hash, status: z.string().min(1), file: z.string(), sha256: hash }))
            .length(plan.items.length) }).parse(read(result));
        let name = plan.inventory ?? "inventory.json", digest = plan.inventorySha256;
        const checkInventory = () => sceneCheck(sceneHash(privateFile(root, name, 4 * 1024 * 1024)) === digest,
          "IPE_SERVICE_RESULT_INVALID");
        checkInventory();
        for (const [index, row] of receipt.results.entries()) {
          sceneCheck(row.demandId === plan.items[index]?.demandId && row.file === "ipe-item-" + row.demandId + ".json",
            "IPE_SERVICE_RESULT_INVALID");
          const item = read(row.file);
          sceneCheck(sceneHash(JSON.stringify(item)) === row.sha256, "IPE_SERVICE_RESULT_INVALID");
          z.object({ status: z.literal(row.status) }).parse(item);
          if (row.status === "reused") {
            const next = z.object({ inventory, inventorySha256: hash }).parse(item);
            name = next.inventory;
            digest = next.inventorySha256;
          }
        }
        checkInventory();
        sceneCheck(unchanged() && !present(failed) && name === receipt.inventory && digest === receipt.inventorySha256,
          "IPE_SERVICE_RESULT_INVALID");
      };
      const cwd = fileURLToPath(new URL("../../../", import.meta.url));
      const script = join(cwd, "scripts/tools/scene-ipe.mts");
      sceneCheck(realpathSync(script) === script && statSync(script).isFile() && unchanged(), "IPE_SERVICE_UNAVAILABLE");
      if (cancelled()) return;
      write(start, { requestSha256, batchSha256 });
      if (cancelled() || !unchanged()) return failure("IPE_SERVICE_STOPPED");
      child = spawn(process.execPath, ["--import", "tsx", script, "batch", "--root", root, "--service"], {
        cwd, stdio: "ignore", detached: true, env: { PATH: process.env.PATH, WL_FFMPEG: process.env.WL_FFMPEG },
      });
      child.once("error", () => {
        if (!child) return;
        release();
        failure("IPE_SERVICE_LAUNCH_FAILED");
      });
      child.once("close", code => {
        if (!child) return;
        release();
        if (code !== 0) return failure("IPE_SERVICE_BATCH_FAILED");
        checkPublication();
      });
      process.once("exit", stop);
      // Keep cancellation live even while the original worker awaits a heartbeat.
      monitor = setInterval(() => {
        try { if (cancelled() || !unchanged()) stop(); }
        catch { stop(); }
      }, 500);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") failure("IPE_SERVICE_LAUNCH_FAILED");
    }
  }
  return { poll, stop };
}

export async function awaitSceneManifest(root: string, request: Request, control: {
  timeoutMs: number; aborted: () => boolean; heartbeat: () => Promise<void>;
}): Promise<SceneManifestPin> {
  const { tenantId, workspaceId, projectId, aspectRatio, modelId } = request;
  const shots = request.shots.map(row => {
    const fields = row.fields && typeof row.fields === "object" ? row.fields as Record<string, unknown> : {};
    const hint = (key: string) => {
      const v = fields[key] ?? row[key];
      return typeof v === "string" && !/data:|https?:\/\//i.test(v) ? v.slice(0, 800) : undefined;
    };
    sceneCheck(typeof row.shotId === "string" && row.shotId.trim(), "SCENE_SHOT_INVALID");
    return { shotId: row.shotId, sceneId: hint("sceneId") ?? hint("scene_id"), spaceId: hint("spaceId") ?? hint("space_id"),
      scene: hint("scene"),
      camera: hint("camera") ?? hint("camera_movement"), composition: hint("composition"), action: hint("action") };
  });
  sceneCheck(modelId === "happywan" && shots.length && new Set(shots.map(s => s.shotId)).size === shots.length,
    "SCENE_REQUEST_INVALID");
  const data = Buffer.from(JSON.stringify({ tenantId, workspaceId, projectId, aspectRatio, modelId, shots }, null, 2) + "\n");
  sceneCheck(data.length <= 4 * 1024 * 1024 && !existsSync(join(root, "approved.json")), "SCENE_INBOX_OCCUPIED");
  try { writeFileSync(join(root, "request.json"), data, { mode: 0o600, flag: "wx" }); }
  catch { throw new SceneArchiveError("SCENE_INBOX_WRITE_FAILED"); }
  const deadline = Date.now() + control.timeoutMs;
  const requestSha256 = sceneHash(data);
  const service = process.env.HR_SCENE_IPE_AUTO === "1"
    ? ipeService(root, requestSha256, deadline, control.aborted) : undefined;
  let nextBeat = 0;
  try {
    while (Date.now() < deadline) {
      sceneCheck(!control.aborted(), "SCENE_HANDOFF_ABORTED");
      if (existsSync(join(root, "approved.json"))) return approvedSceneManifest(root, requestSha256);
      if (Date.now() >= nextBeat) {
        await control.heartbeat();
        nextBeat = Date.now() + 15_000;
        continue;
      }
      service?.poll();
      await delay(Math.min(1000, Math.max(0, deadline - Date.now())));
    }
    throw new SceneArchiveError("SCENE_HANDOFF_TIMEOUT");
  } finally {
    service?.stop();
  }
}
