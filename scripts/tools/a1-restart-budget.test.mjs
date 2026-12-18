import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, linkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./lib/a1-budget-test-support.mjs";

const rejected = promise => assert.rejects(promise, { message: "A1_RESTART_BUDGET_UNVERIFIED" });

test("A1 first rejection accepts two settled native calls at the exact time boundaries, read-only", async t => {
  const { verify, control } = await fixture(t);
  assert.deepEqual(await Promise.all([verify(), verify()]), [true, true]);
  assert.equal(control.calls, 2);
});

test("A1 malformed, foreign, non-private, retained or replayed WAL fails before contacting any relay", async t => {
  const { rows, verify, save, env, dir, journal, scopePath, control } = await fixture(t);
  for (const mutate of [
    r => r.pop(), r => r.push(r[1]), r => { r[1].at--; }, r => { r[4].at++; }, r => { r[4].hash = r[2].hash; },
    r => { r[1].wireSha256 = "d".repeat(64); }, r => { r[3].claim.microCny--; }, r => { r[4].usage.microCny++; },
    r => { r[2].usage.cachedInputTokens = 101; }, r => { r[4].type = "retain"; }, r => { r[1].type = "reserve-weekend"; },
    r => { r[0].task = "elsewhere"; }, r => { r[0].approval.textOnly = false; }, r => { r[0].scope.video.seconds++; },
    r => { r[0].port++; }, r => { r[0].approval.approvedMicroCny++; }, r => { r[3] = r[1]; r[4] = r[2]; },
  ]) {
    const copy = structuredClone(rows);
    mutate(copy);
    save(copy);
    await rejected(verify());
  }
  save();
  for (const params of [{ taskId: "" }, { scopeVideo: {} }, { approvedMicroCny: Number.MAX_SAFE_INTEGER + 1 },
    { attemptFailedAt: "not a time" }, { env: { ...env, LLM_BASE_URL: env.LLM_BASE_URL + "@example.com" } },
    { env: { ...env, CODEX_VIDEO_RUN_ID: "x" } }, { env: { ...env, WORKLOOM_BUDGET_GATEWAY_TOKEN: "bad\nheader" } }]) {
    await rejected(verify(params));
  }
  const link = join(dir, "link");
  symlinkSync(journal, link);
  await rejected(verify({ journal: link }));
  chmodSync(scopePath, 0o644);
  await rejected(verify());
  chmodSync(scopePath, 0o600);
  linkSync(journal, join(dir, "alias"));
  await rejected(verify());
  assert.equal(control.calls, 0);
});

test("A1 unknown, disputed, active, different or unverifiable live gateway totals cannot authorize restart", async t => {
  const { control, verify, env, journal } = await fixture(t);
  const good = control.live;
  for (const mutate of [
    l => { l.approvedMicroCny--; }, l => { l.remainingMicroCny++; }, l => { l.usage.microCny--; },
    l => { l.held = true; }, l => { l.expired = true; }, l => { l.frozen = "unknown"; },
    l => { l.textQueue.waiting = 1; }, l => { l.textQueue.active = true; }, l => { l.reserved.calls++; },
    l => { l.receipts.reverse(); }, l => { l.receipts[0].state = "held"; }, l => { l.tasks.push({}); },
    l => { l.phaseRelays.video.configured = true; }, l => { l.openedAt++; }, l => { l.task = "other"; },
    l => { l.settledLlmTokens.input++; }, l => { l.consumed.microCny++; },
  ]) {
    control.live = structuredClone(good);
    mutate(control.live);
    await rejected(verify());
  }
  control.live = good;
  await rejected(verify({ env: { ...env, WORKLOOM_BUDGET_GATEWAY_TOKEN: "z".repeat(64) } }));
  control.redirect = true;
  const before = control.calls;
  await rejected(verify());
  assert.equal(control.calls, before + 1);
  control.redirect = false;
  for (const body of ["", "{}", "bad", " ".repeat(65537)]) { control.body = body; await rejected(verify()); }
  delete control.body;
  control.change = () => appendFileSync(journal, "\n");
  await rejected(verify());
});
