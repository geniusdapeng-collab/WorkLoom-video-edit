import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installMarketingResumeArchive } from "./marketing-resume-archive.js";
import { requirementCast } from "./requirement-contract.js";
import type { ArchivedPortraitCharacters } from "./portrait-runtime.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Only the archive writer is under test. The worker and portrait runtime
// separately verify the whole manifest, project binding and original JPEGs.
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "marketing-native-consent-")));
  roots.push(dir);
  const profilePath = join(dir, "profile.json");
  const actor = { id: "test-actor", name: "样例甲" };
  const profile = { ...actor, kind: "authorized-real", authorization: { status: "real-authorized", evidence: "虚构授权" } };
  const bytes = Buffer.from(JSON.stringify(profile));
  const profileSha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(profilePath, bytes);
  const archive: ArchivedPortraitCharacters = {
    manifestPath: join(dir, "manifest.json"), manifestSha256: "1".repeat(64),
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", tenantId: "T", workspaceId: "W",
      taskId: "isolated", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅限本测试" },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", selectedAt: "2026-10-01T00:00:00Z",
      rawIntent: "示例出镜", selectedVersion: 1, expectedPortraits: 4 },
    characters: [{ ...actor, version: 1, authorization: { status: "real-authorized" }, files: {},
      profile: { path: profilePath, realPath: profilePath, sha256: profileSha256, bytes: bytes.length } }],
  };
  const source = { profilePath, profileSha256, registrySha256: "b".repeat(64) };
  const person = { ...profile, role: "主角", builtinCharacterSource: source };
  const metadata = { characters: [person], builtinCharacterSelection: {
    schemaVersion: "workloom.video-character-selection/v1", mode: "builtin", registrySha256: source.registrySha256,
    characters: [{ ...actor, source: "builtin", profilePath, profileSha256 }],
  } };
  const wrong = () => { throw new Error("unexpected engine entry"); };
  const system = { _runProductTruthCheckGate: wrong, _confirmRequirementList: wrong,
    requirementDiscoveryEngine: { discover: wrong }, _convertDiscoveryToRequirementList: wrong,
    _confirmPRD: async (value: unknown) => value, prdGenerator: { generate: wrong },
    scriptEngine: { process: wrong }, productionEngine: { produce: wrong } };
  const file = join(dir, "native", "G4-1.json");
  return { system, dir, archive, metadata, person, profilePath, file };
}

describe("实名营销归档的选角摘要与凭据过滤", () => {
  it("只有受控档案本人授权原样进入已审人物合同", async () => {
    const f = fixture();
    installMarketingResumeArchive(f.system, f.dir, undefined, f.archive);
    const input = { approved: true, metadata: f.metadata, cast: requirementCast(f.metadata),
      headers: { Authorization: "opaque", apiKey: "opaque", auth_token: "opaque", refreshToken: "opaque" },
      extra: [{ authorization: f.person.authorization },
        { ...f.person, id: "other" }, { ...f.person, builtinCharacterSource: { profileSha256: "0".repeat(64) } },
        { ...f.person, authorization: { ...f.person.authorization, note: "opaque" } },
        { ...f.person, authorization: "opaque" }] };
    expect(await f.system._confirmPRD(input)).toBe(input);
    const text = readFileSync(f.file, "utf8"), archived = JSON.parse(text);
    expect(requirementCast(archived.metadata)).toEqual(input.cast);
    expect(archived.cast).toEqual(input.cast);
    expect(archived.headers).toEqual({});
    for (const other of archived.extra) expect(other).not.toHaveProperty("authorization");
    expect(text).not.toContain("opaque");
    expect(readFileSync(f.file + ".sha256", "utf8").trim()).toEqual(createHash("sha256").update(text).digest("hex"));
  });

  it("无已核验的归档选择时不从剪辑数据恢复同形字段", async () => {
    const f = fixture();
    installMarketingResumeArchive(f.system, f.dir);
    await f.system._confirmPRD(f.metadata);
    expect(JSON.parse(readFileSync(f.file, "utf8")).characters[0]).not.toHaveProperty("authorization");
  });

  it("任务授权标识 task-bound-real-person-consent 不被 sk- 规则误脱敏，真实凭据仍过滤", async () => {
    const f = fixture();
    installMarketingResumeArchive(f.system, f.dir);
    await f.system._confirmPRD({ approved: true, consistencyRequirements: "task-bound-real-person-consent",
      leakedKey: "sk-" + "a".repeat(24), leakedBearer: "Bearer " + "b".repeat(20) });
    const text = readFileSync(f.file, "utf8"), archived = JSON.parse(text);
    expect(archived.consistencyRequirements).toBe("task-bound-real-person-consent");
    expect(archived.leakedKey).toBe("[redacted]");
    expect(archived.leakedBearer).toBe("[redacted]");
    expect(text).not.toContain("sk-aaaa");
    expect(text).not.toContain("Bearer bbb");
  });

  it.each(["changed", "duplicate", "foreign"] as const)("档案异常时在写入原件前停止（%s）", mode => {
    const f = fixture();
    if (mode === "changed") writeFileSync(f.profilePath, "{}");
    if (mode === "duplicate") f.archive.characters.push(structuredClone(f.archive.characters[0]!));
    if (mode === "foreign") f.archive.characters[0]!.name = "示例乙";
    expect(() => installMarketingResumeArchive(f.system, f.dir, undefined, f.archive)).toThrow("MARKETING_ARCHIVE_PORTRAIT");
    expect(existsSync(join(f.dir, "native"))).toBe(false);
  });
});
