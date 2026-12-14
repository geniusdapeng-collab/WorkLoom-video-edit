import { readCinematicDirectives } from "@hyperreality/video-studio";
import { renderSha256, verifiedProviderPrompt, type CompiledProviderRequest } from "./compiled-request.js";

type Row = Record<string, unknown>;
const record = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const exactlyOne = (rows: unknown, id: string) => {
  const values = Array.isArray(rows) ? rows.map(record).filter(v => (v.shotId ?? v.shot_id) === id) : [];
  return values.length === 1 ? values[0] : undefined;
};

/** Read only after task acceptance + verified ingestion. Historical material
 * with no trace stays valid media but never earns a director attribution. */
export function cinematicDelivery(stages: unknown, shotId: string, prompt: string,
  request: CompiledProviderRequest, payloadHash: string) {
  const base = { shotId, payloadHash, visualReview: "unverified" as const };
  const unknown = { ...base, status: "unverified" as const, skills: [] };
  const recorded = exactlyOne(record(record(stages).directorSkills).details, shotId);
  const native = exactlyOne(record(record(stages).productionEngine).prompts, shotId);
  if (!recorded || !native || !Array.isArray(native._cinematicDirectives)
      || !Array.isArray(recorded.skills) || recorded.promptHash !== renderSha256(prompt)
      || native.prompt !== prompt || recorded.directiveHash !== record(native._workloomSkillPlan).directiveHash) return unknown;
  try {
    const selected = readCinematicDirectives(native);
    const text = verifiedProviderPrompt(request, payloadHash, prompt);
    const block = text.match(/【(?:导演意图|导演指令|导演指导|director_instruction)】([^【]*)/iu)?.[1];
    if (selected.length !== recorded.skills.length) return unknown;
    if (!selected.length) return recorded.status === "not_applicable"
      ? { ...base, status: "not_applicable" as const, skills: [] } : unknown;
    const instruction = record(native.fields).director_instruction;
    if (recorded.status !== "passed" || typeof instruction !== "string" || !block) return unknown;
    const skills = [];
    for (const [index, d] of selected.entries()) {
      const item = record(recorded.skills[index]);
      const instructionHash = renderSha256(d.instruction);
      if (item.retained !== true || item.file !== d.file || item.skill_id !== d.skill_id
          || item.techniqueHash !== d.techniqueHash || item.instructionHash !== instructionHash
          || !instruction.includes(d.instruction) || !block.includes(d.instruction)) return unknown;
      skills.push({ skillId: d.skill_id, instructionHash, techniqueHash: d.techniqueHash });
    }
    return { ...base, status: "retained" as const, skills };
  } catch (error) {
    // Evidence is supplemental. Invalid or incomplete historic direction
    // cannot confer attribution and never justifies another render.
    if (error instanceof Error) return unknown;
    throw error;
  }
}
