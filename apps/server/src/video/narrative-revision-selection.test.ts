import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPool } from "./gen/db.js";
import { narrativeRevisionPin, selectNarrativeDraft } from "./narrative-revision-selection.js";

const read = vi.hoisted(() => vi.fn());
vi.mock("./narrative-draft-source.js", () => ({ readNarrativeDraftSource: read }));
const hash = "a".repeat(64);
const scope = { tenantId: "T-1", workspaceId: "W-2" };
const projectId = "V-3";
const source = "T-1/W-2/V-3/3/" + hash + "/5";
const input = { app: {} as AppPool, scope, projectId, currentAttempt: 5, workDir: "/unused",
  projectCreatedAt: "2025-01-01T00:00:00.000Z", resumeRequest: {}, resolvedMetadata: {} };

beforeEach(() => {
  vi.stubEnv("WORKLOOM_HAPPYWAN_REVISION", source);
  vi.stubEnv("WORKLOOM_HAPPYWAN_TIMED_PROJECT", projectId);
  vi.stubEnv("PROMPT_CONTRACT_V2", "enforce");
  read.mockResolvedValue({ sourceStageRunId: "SR-1", runId: "RUN-1", reports: {}, shots: [], stages: {} });
});
afterEach(() => { vi.unstubAllEnvs(); read.mockReset(); });

describe("single attempt, server-bound narrative draft", () => {
  it("does not honor any client-supplied revision in ordinary production", async () => {
    vi.stubEnv("WORKLOOM_HAPPYWAN_REVISION", undefined);
    const attempt = { ...input, resolvedMetadata: { WORKLOOM_HAPPYWAN_REVISION: source, narrativeDraft: { shots: [] } } };
    expect(await selectNarrativeDraft(attempt, true)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
  it.each(["", " ", source + "/", source + "/6", source.replace("/3/", "/0/"), source.replace("/3/", "/03/"),
    source.replace("/3/", "/5/"), source.replace("/3/", "/6/"), source.replace("/3/", "/3.5/"),
    source.replace(hash, hash.toUpperCase()), source.replace(hash, hash.slice(1)), source.replace(hash, hash + "0"),
    source.replace("T-1", "T-2"), source.replace("W-2", "W-1"), source.replace("V-3", "V-1"),
    source.slice(0, -1) + "05", source.slice(0, -1) + "6"])("rejects conflicting or invalid pin %s", pin => {
      expect(() => narrativeRevisionPin(pin, scope, projectId, 5)).toThrow("PIN_INVALID");
    });
  it.each(["project", "policy", "created", "route"])("does not read past data when disabled by %s", async mode => {
    if (mode === "project") vi.stubEnv("WORKLOOM_HAPPYWAN_TIMED_PROJECT", "other");
    if (mode === "policy") vi.stubEnv("PROMPT_CONTRACT_V2", "shadow");
    await expect(selectNarrativeDraft(mode === "created" ? { ...input, projectCreatedAt: null } : input,
      mode !== "route")).rejects.toThrow("DISABLED");
    expect(read).not.toHaveBeenCalled();
  });
  it("reads the pinned source and reopens the original at every boundary", async () => {
    const selected = await selectNarrativeDraft(input, true);
    expect(selected).toMatchObject({ projectId, sourceOutputSha256: hash, sourceAttempt: 3, sourceStageRunId: "SR-1" });
    await selected!.assertCurrent();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith({ ...input, sourceOutputSha256: hash, sourceAttempt: 3 });
    read.mockResolvedValueOnce({ sourceStageRunId: "SR-2" });
    await expect(selected!.assertCurrent()).rejects.toThrow("SOURCE_CHANGED");
  });
  it("rejects withdrawn authority even when the archive is unchanged", async () => {
    const selected = await selectNarrativeDraft(input, true);
    vi.stubEnv("WORKLOOM_HAPPYWAN_REVISION", undefined);
    await expect(selected!.assertCurrent()).rejects.toThrow("SOURCE_CHANGED");
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("propagates the original read failure without trying the full pipeline", async () => {
    read.mockRejectedValueOnce(new Error("source stale"));
    await expect(selectNarrativeDraft(input, true)).rejects.toThrow("source stale");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
