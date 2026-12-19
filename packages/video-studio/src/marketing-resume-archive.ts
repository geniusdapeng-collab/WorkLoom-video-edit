import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ArchivedPortraitCharacters } from "./portrait-runtime.js";

type Obj = Record<string, unknown>;
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

// The character's consent field participates in the approved cast digest.
// Keep only the exact profile value on that actor. HTTP authorization headers
// and any unrecognized or altered authorization fields are still discarded.
function portraitConsent(archive?: ArchivedPortraitCharacters) {
  if (!archive?.realPersonConsent) return;
  const actor = archive.characters[0];
  if (!actor || archive.characters.length !== 1 || realpathSync(actor.profile.path) !== actor.profile.path) {
    throw new Error("MARKETING_ARCHIVE_PORTRAIT");
  }
  const bytes = readFileSync(actor.profile.path);
  if (hash(bytes) !== actor.profile.sha256) throw new Error("MARKETING_ARCHIVE_PORTRAIT");
  const profile = JSON.parse(bytes.toString("utf8")) as Obj;
  if (profile.kind !== "authorized-real" || profile.id !== actor.id || profile.name !== actor.name
    || (profile.authorization as Obj | undefined)?.status !== "real-authorized") {
    throw new Error("MARKETING_ARCHIVE_PORTRAIT");
  }
  return (holder: Obj, value: unknown) => {
    const source = holder.builtinCharacterSource as Obj | undefined;
    return holder.kind === profile.kind && holder.id === profile.id && holder.name === profile.name
      && source?.profilePath === actor.profile.path && source.profileSha256 === actor.profile.sha256
      && isDeepStrictEqual(value, profile.authorization);
  };
}

function createArchiveWriter(directory: string, archive?: ArchivedPortraitCharacters) {
  if (realpathSync(directory) !== directory) throw new Error("MARKETING_ARCHIVE_PATH");
  const matchesConsent = portraitConsent(archive);
  const root = join(directory, "native");
  mkdirSync(root, { mode: 0o700 });
  const counters = new Map<string, number>();
  return function save(step: string, value: unknown) {
    const n = 1 + (counters.get(step) ?? 0);
    counters.set(step, n);
    const body = JSON.stringify(value, function(this: Obj, key, v: unknown) {
      if (key === "authorization" && matchesConsent?.(this, v)) return v;
      if (/^(api_?key|authorization|auth_?token|access_?token|refresh_?token|secret|password|cookie|agentConfig|llmConfig|engineConfig|credentials)$/i.test(key)) return undefined;
      if (typeof v === "string" && /(?:\bBearer\s+[A-Za-z0-9._-]{8,}|(?:^|[^A-Za-z0-9])(?:gh[pousr]_|sk-)[a-zA-Z0-9_-]{18,})/i.test(v)) return "[redacted]";
      return typeof v === "bigint" ? String(v) : v;
    });
    if (!body || Buffer.byteLength(body) > 32 * 1024 * 1024 || realpathSync(root) !== root) throw new Error("MARKETING_ARCHIVE_DATA");
    const file = join(root, step + "-" + n + ".json");
    const sha256 = hash(body);
    writeFileSync(file, body, { flag: "wx", mode: 0o600 });
    writeFileSync(file + ".sha256", sha256 + "\n", { flag: "wx", mode: 0o600 });
    return { file, sha256 };
  };
}

/** Retain the exact G6-reviewed array even when this G7 attempt is rejected. */
export function archiveReviewedMarketingPrompts(directory: string, prompts: unknown, production?: Obj, archive?: ArchivedPortraitCharacters) {
  const save = createArchiveWriter(directory, archive);
  return { reviewed: save("g6-reviewed", prompts), production: production && save("production", production) };
}

/** Archive the native data returned at each transition. No engine configuration or request arguments. */
export function installMarketingResumeArchive(system: object, directory: string, onG4Archived?: () => Promise<void>,
  archive?: ArchivedPortraitCharacters) {
  const save = createArchiveWriter(directory, archive);
  const source = system as Obj;
  // The native generator continues to mutate the confirmed theme until the
  // truth check. Archive that exact object, including its injected dossier.
  const truth = source._runProductTruthCheckGate;
  if (typeof truth !== "function") throw new Error("MARKETING_ARCHIVE_METHOD:_runProductTruthCheckGate");
  source._runProductTruthCheckGate = function (this: object, metadata: unknown, output: unknown, ...rest: unknown[]) {
    const approval = ((output as Obj)?.confirmations as Obj | undefined)?.creativeTheme as Obj | undefined;
    if (approval?.approved === true) save("theme", approval);
    return Reflect.apply(truth, this, [metadata, output, ...rest]);
  };
  for (const [engine, name, step] of [
    ["requirementDiscoveryEngine", "discover", "discovery"],
    ["", "_convertDiscoveryToRequirementList", "requirements"],
    ["", "_confirmRequirementList", "G3"],
    ["prdGenerator", "generate", "prd"],
    ["", "_confirmPRD", "G4"],
    ["scriptEngine", "process", "script"],
    ["productionEngine", "produce", "production"],
  ] as const) {
    const owner = engine ? source[engine] as Obj : source;
    const original = owner?.[name];
    if (typeof original !== "function") throw new Error("MARKETING_ARCHIVE_METHOD:" + name);
    const record = (value: unknown) => {
      save(step, value);
      // The independent decision must be durable before downstream work starts.
      if (step === "G4" && (value as Obj | null)?.approved === true && onG4Archived) {
        return onG4Archived().then(() => value);
      }
      return value;
    };
    owner[name] = function (this: object, ...args: unknown[]) {
      // A guarded produce may throw before it returns any result. The first argument is its blueprint.
      if (step === "production") save("blueprint", args[0]);
      const result: unknown = Reflect.apply(original, this, args);
      return result instanceof Promise ? result.then(record) : record(result);
    };
  }
  // G6 reviews may edit fields in place. Keep both actual arrays, never
  // interpret a snapshot as a permit to skip approval or to render.
  return {
    beforeReview: (prompts: unknown) => save("g6-source", prompts),
    afterReview: (prompts: unknown) => save("g6-reviewed", prompts),
  };
}
