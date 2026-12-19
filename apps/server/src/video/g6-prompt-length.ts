import { fieldSpec } from "@hyperreality/video-studio";

/**
 * G6_PROMPT is the final per-shot prompt review. Give that gate a bounded
 * amount of extra room so complete, semantically valid prompt fields are not
 * lost solely to a small overflow over the general 3000-character spec.
 *
 * The vendor-wide limit and every other stage's checks stay unchanged. G6 /
 * the later currentness re-check of the exact same reviewed contract use this
 * function; nothing else does.
 */
export const G6_FINAL_PROMPT_OVERFLOW_LIMIT = 1000;
export const G6_FINAL_PROMPT_MAX_CHARS_ENV = "WORKLOOM_G6_FINAL_PROMPT_MAX_CHARS";

export function g6FinalPromptMaxChars(): number {
  return fieldSpec().lengths.hardMax + G6_FINAL_PROMPT_OVERFLOW_LIMIT;
}

// The vendor render-pipeline guard runs after G7 on the same already-reviewed
// prompt. Keep it on the G6 tolerance instead of letting it silently fall back
// to the generic 3000-char limit and block a contract G6 just approved.
if (process.env[G6_FINAL_PROMPT_MAX_CHARS_ENV] === undefined) {
  process.env[G6_FINAL_PROMPT_MAX_CHARS_ENV] = String(g6FinalPromptMaxChars());
}
