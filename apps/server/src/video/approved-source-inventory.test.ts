import { beforeEach, describe, expect, it, vi } from "vitest";
import { readPromptRepairPlan } from "./approved-source-plan.js";

const mocks = vi.hoisted(() => ({ meta: vi.fn(), query: vi.fn() }));
vi.mock("./archive-host.js", async importOriginal => ({
  ...await importOriginal<typeof import("./archive-host.js")>(), readProjectMeta: mocks.meta, scopedRows: mocks.query,
}));
const scope = { tenantId: "T", workspaceId: "ws" };
const latest = { status: "failed", run_id: "RUN-latest", attempt: 25, output_ref: null };
const indexed = { status: "failed", run_id: "RUN-indexed", attempt: 24, output_sha256: "a".repeat(64),
  input_ref: "stages/preproduction/attempt-24.input.json", output_ref: "stages/preproduction/attempt-24.output.json" };

describe("pre-G6 repair diagnostics", () => {
  beforeEach(() => {
    mocks.meta.mockReset().mockResolvedValue({ kind: "marketing", createdAt: "2026-10-10T00:00:00Z" });
    mocks.query.mockReset().mockResolvedValueOnce([latest]);
  });
  it("lists historical references without exposing paths, treating them as approval, or launching work", async () => {
    mocks.query.mockResolvedValueOnce([latest, indexed, { ...indexed, run_id: "RUN-unknown", attempt: 23, error_class: "RECEIPT_UNVERIFIED" },
      { ...indexed, run_id: "../other", attempt: 22 }]);
    const response = await readPromptRepairPlan(scope, "P");
    expect(response).toMatchObject({ kind: "unavailable", code: "SOURCE_REF_INVALID",
      message: expect.stringContaining("--status"), recovery: { action: "inspect-original-receipt", hasEarlierAttempts: false,
        attempts: [{ attempt: 25, runId: "RUN-latest", evidence: "missing-index" },
          { attempt: 24, runId: "RUN-indexed", evidence: "indexed" }, { attempt: 23, runId: "RUN-unknown", evidence: "reconcile" }] } });
    expect(response).not.toHaveProperty("planDigest");
    expect(JSON.stringify(response)).not.toContain("stages/");
    expect(mocks.query).toHaveBeenLastCalledWith(scope, expect.stringContaining("ORDER BY attempt DESC LIMIT 21"), ["ws", "P"]);
  });
  it("bounds the list and reports older records", async () => {
    mocks.query.mockResolvedValueOnce(Array.from({ length: 21 }, (_, i) => ({ ...latest, attempt: 25 - i })));
    const response = await readPromptRepairPlan(scope, "P");
    if (response.kind !== "unavailable") throw new Error("not a field-repair source");
    expect(response.recovery?.attempts).toHaveLength(20);
    expect(response.recovery?.hasEarlierAttempts).toBe(true);
  });
  it("retains the primary error if the secondary inventory fails", async () => {
    mocks.query.mockRejectedValueOnce(new Error("private diagnostic"));
    const response = await readPromptRepairPlan(scope, "P");
    expect(response).toMatchObject({ kind: "unavailable", code: "SOURCE_REF_INVALID", message: expect.stringContaining("暂时无法读取") });
    expect(JSON.stringify(response)).not.toContain("private diagnostic");
  });
  it("does not query history outside project scope", async () => {
    mocks.meta.mockResolvedValue(null);
    expect(await readPromptRepairPlan(scope, "P")).not.toHaveProperty("recovery");
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
