/** Private-host accounting for a stopped discovery pass. A failed validator
 * identifies the failure only. The worker also has to prove which paid calls
 * ran, and that every one of them completed before the local exception. */
type Row = Record<string, unknown>;

const target = "REQUIREMENT_DISCOVERY_UNVERIFIED: ReferenceCurator response 包含未声明字段；validation "
  + '{"kind":"schema","path":"ReferenceCurator response","keyword":"additionalProperties"}';
const agents = ["AudienceProfiler", "SceneArchitect", "RiskAssessor", "ReferenceCurator"];
const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error("G3_RESUME_DISCOVERY_" + detail);
}
function record(value: unknown): Row {
  check(value && typeof value === "object" && !Array.isArray(value), "RECORD");
  return value as Row;
}
function lines(bytes: Buffer) {
  const entries = new TextDecoder("utf8", { fatal: true }).decode(bytes).split("\n");
  check(entries.pop() === "" && entries.length > 0, "LINES");
  return entries.map(line => record(JSON.parse(line)));
}
function timestamp(iso: unknown) {
  check(typeof iso === "string" && positive(Date.parse(iso)) && new Date(iso).toISOString() === iso, "TIME");
  return Date.parse(iso);
}

/** This route accepts the sequential text-only WAL. Freezes, overlap, partial
 * settlement and extra operations (including after the crash) need another
 * reconciliation. A settlement can never prove an approval. */
function settledCalls(bytes: Buffer, task: string, start: number, end: number) {
  const [header, ...events] = lines(bytes);
  check(header?.schema === "workloom.provider-budget-wal/v2" && header.type === "open"
    && header.task === task && positive(header.at) && Number(header.at) < start && events.length % 2 === 0, "LEDGER");
  let last = Number(header.at);
  const seen = new Set<unknown>(), calls: { opened: number; closed: number }[] = [];
  for (let i = 0; i < events.length; i += 2) {
    const reserve = events[i]!, settle = events[i + 1]!;
    const claim = record(reserve.claim), usage = record(settle.usage);
    const opened = Number(reserve.at), closed = Number(settle.at);
    check(reserve.type === "reserve" && hash(reserve.hash) && hash(reserve.wireSha256) && !seen.has(reserve.hash)
      && settle.type === "settle" && settle.hash === reserve.hash && claim.kind === "llm" && usage.kind === "llm"
      && positive(claim.inputTokens) && positive(claim.maxOutputTokens) && positive(claim.microCny)
      && positive(usage.inputTokens) && positive(usage.outputTokens) && Number(usage.outputTokens) <= Number(claim.maxOutputTokens)
      && Number.isSafeInteger(usage.microCny) && Number(usage.microCny) >= 0 && Number(usage.microCny) <= Number(claim.microCny)
      && positive(reserve.at) && positive(settle.at) && last <= opened && opened <= closed && closed <= end
      && (closed < start || opened >= start), "UNSETTLED");
    seen.add(reserve.hash);
    last = closed;
    if (opened >= start) calls.push({ opened, closed });
  }
  check(calls.length >= 5 && calls.length <= 8, "CALLS");
  return calls;
}

export function verifyDiscoveryAccounting(input: {
  claim: Row; error: Row; attempt: number; task: string; journal: Buffer; diagnostic: Buffer;
}) {
  const start = timestamp(input.claim.claimedAt), end = timestamp(input.error.failedAt);
  check(start < end && input.error.errorClass === "BUG" && input.error.message === target, "EXCEPTION");
  const calls = settledCalls(input.journal, input.task, start, end);
  // Log writes are asynchronous, so timeline comparisons use the worker's
  // event timestamps, not the order in which the writes reached disk.
  const log = lines(input.diagnostic).map((entry): Row & { time: number } => ({ ...entry, time: timestamp(entry.ts) }))
    .filter(entry => entry.time >= start).sort((a, b) => a.time - b.time);
  check(log.every(e => e.time <= end && e.stage === "preproduction" && e.attempt === input.attempt
    && typeof e.msg === "string" && !/G[3-7]_(?:INSIGHT|PRD|PORTRAIT|PROMPT|FINAL)\b/u.test(e.msg)), "LOG_SCOPE");
  const starts = log.filter(e => String(e.msg).startsWith("[DEBUG] Agent="));
  const failures = log.filter(e => e.level === "error");
  check(starts.length === calls.length && failures.length === 1 && String(failures[0]!.msg).trim() === "❌ [系统错误] " + target
    && failures[0]!.time >= calls.at(-1)!.closed, "DIAGNOSTIC");
  let index = 0, retry = false;
  for (const [i, call] of calls.entries()) {
    const event = starts[i]!, agent = agents[index];
    const match = /^\[DEBUG\] Agent=([A-Za-z]+), useSchema=(provided|null), schemaSize=(\d+)$/u.exec(String(event.msg));
    check(agent && event.level === "info" && match?.[1] === agent
      && (agent === "SceneArchitect" ? match[2] === "null" && match[3] === "0" : match[2] === "provided" && Number(match[3]) > 0)
      && (i ? calls[i - 1]!.closed : start) <= event.time && event.time <= call.opened, "AGENT");
    const until = starts[i + 1]?.time ?? end;
    const prefix = "[" + agent + "] ";
    const outcomes = log.filter(e => e.time >= call.closed && e.time <= until
      && String(e.msg).trim().startsWith(prefix)).map(e => ({
        level: e.level, message: String(e.msg).trim().slice(prefix.length),
      })).filter(e => /^(?:✅ 完成|⚠️ 第)/u.test(e.message));
    check(outcomes.length === 1, "OUTCOME");
    const { level, message } = outcomes[0]!;
    if (agent === "ReferenceCurator") {
      check(level === "warn" && message === "⚠️ 第" + (retry ? 2 : 1) + "次失败: " + target, "SCHEMA");
      if (retry) index++;
      retry = !retry;
    } else if (level === "info" && /^✅ 完成 \(\d+ms\)$/u.test(message)) {
      index++;
      retry = false;
    } else {
      // A previous agent may have corrected a local schema failure. Do not
      // accept a provider/network error, even if a later request completed.
      check(!retry && level === "warn" && message.startsWith("⚠️ 第1次失败: REQUIREMENT_DISCOVERY_UNVERIFIED: "
        + agent + " response ") && message.includes('；validation {"kind":"schema","path":"' + agent + ' response'), "PRIOR");
      retry = true;
    }
  }
  check(index === agents.length && !retry, "INCOMPLETE");
  return calls.length;
}
