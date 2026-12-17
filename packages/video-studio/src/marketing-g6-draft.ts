type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Reproduce only the old PRD.fromBlueprint JSON fallback and RuleRepairer
 * prefix. The native snapshot retains its original property order. Never
 * guess a different serialization or strip an arbitrary JSON-looking phrase.
 */
function oldAnchor(blueprint: Row) {
  const first = Array.isArray(blueprint.scenes) && blueprint.scenes[0];
  if (!row(first) || first.description || first.purpose || first.scene) return;
  const meta = blueprint._metadata || (row(blueprint.config) && blueprint.config._metadata);
  const style = typeof blueprint.style === "string" ? blueprint.style : row(blueprint.style) && blueprint.style.primary;
  if (row(meta) && meta.styleDirection || style) return;
  const text = JSON.stringify(first);
  if (text.length > 30) return text.slice(0, 30) + "，";
}

/** Both the blueprint and original G6 source have already passed the
 * server-bound digest and shot-order checks. Apply only to live copies.
 * A contract-bound revision can be shorter than its original source. */
export function legacyG6DraftProjection(blueprint: Row, source: Row[]) {
  const prefix = oldAnchor(blueprint);
  if (!prefix) return;
  const contaminated = (value: unknown): value is string =>
    typeof value === "string" && value.startsWith(prefix) && !!value.slice(prefix.length).trim();
  const keys = ["scene", "director_instruction"] as const;
  const affected = source.map(shot => {
    const fields = shot.fields;
    if (!row(fields) || shot._promptLengthSyncedBy !== "FieldRepairAgent") return [];
    return keys.filter(key => contaminated(fields[key]));
  });
  if (!affected.some(fields => fields.length)) return;
  return (copies: Row[]) => {
    for (const [index, shot] of copies.entries()) {
      for (const key of affected[index]!) {
        const aliases = key === "scene" ? ["scene", "fusionText"] : ["director_instruction", "directorInstruction"];
        for (const target of [shot, shot.fields]) {
          if (!row(target)) continue;
          for (const alias of aliases) {
            const text = target[alias];
            if (contaminated(text)) target[alias] = text.slice(prefix.length);
          }
        }
        // Native prompts may compress a field independently. Remove only
        // the prefix after its own label, preserving the entire remaining text.
        const { prompt } = shot;
        if (typeof prompt !== "string") continue;
        const mark = (key === "scene" ? /(?:^|\s)(?:\d{1,2}\.)?【场景】/u
          : /(?:^|\s)(?:\d{1,2}\.)?【导演(?:意图|指令)】/u).exec(prompt);
        if (!mark) continue;
        const start = mark.index + mark[0].length;
        if (prompt.startsWith(prefix, start)) {
          const clean = prompt.slice(0, start) + prompt.slice(start + prefix.length);
          shot.prompt = clean;
          shot.promptCharCount = clean.length;
        }
      }
    }
  };
}
