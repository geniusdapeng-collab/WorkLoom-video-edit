import { isDeepStrictEqual } from "node:util";
import { readNarrativeDraftSource } from "./narrative-draft-source.js";

type Source = Parameters<typeof readNarrativeDraftSource>[0];

/** Optional, single-attempt operator pin on an isolated Studio worker.
 * No HTTP request field selects a historical source or supplies its bodies. */
export function narrativeRevisionPin(value: string | undefined, scope: Source["scope"], projectId: string, attempt: number) {
  if (value === undefined) return;
  const [tenant, workspace, project, from, hash, target, ...extra] = value.split("/");
  if (!tenant || !workspace || !project || tenant !== scope.tenantId || workspace !== scope.workspaceId
    || project !== projectId || !from || !/^[1-9]\d*$/u.test(from) || !Number.isSafeInteger(Number(from))
    || !hash || !/^[a-f0-9]{64}$/u.test(hash) || !Number.isSafeInteger(attempt) || Number(from) >= attempt
    || target !== String(attempt) || extra.length) throw new Error("NARRATIVE_REVISION_PIN_INVALID");
  return { sourceAttempt: Number(from), sourceOutputSha256: hash };
}

export async function selectNarrativeDraft(
  request: Omit<Source, "sourceAttempt" | "sourceOutputSha256" | "projectCreatedAt"> & { projectCreatedAt: string | null },
  eligible: boolean,
) {
  const value = process.env.WORKLOOM_HAPPYWAN_REVISION;
  const pin = narrativeRevisionPin(value, request.scope, request.projectId, request.currentAttempt);
  if (!pin) return;
  const enabled = () => process.env.WORKLOOM_HAPPYWAN_TIMED_PROJECT === request.projectId
    && process.env.WORKLOOM_HAPPYWAN_REVISION === value && process.env.PROMPT_CONTRACT_V2 === "enforce";
  if (!eligible || !enabled() || !request.projectCreatedAt) throw new Error("NARRATIVE_REVISION_DISABLED");
  const opts: Source = { ...request, ...pin, projectCreatedAt: request.projectCreatedAt };
  const source = await readNarrativeDraftSource(opts);
  return { ...structuredClone(source), ...pin, projectId: request.projectId,
    assertCurrent: async () => {
      if (!enabled() || !isDeepStrictEqual(source, await readNarrativeDraftSource(opts)) || !enabled()) {
        throw new Error("NARRATIVE_REVISION_SOURCE_CHANGED");
      }
    } };
}
