/** A negative declaration is not a malformed image path. Keep the native
 *  asset check for every actual reference and for ambiguous field aliases. */
type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => Boolean(v && typeof v === "object" && !Array.isArray(v));

export function noCastNarrative(metadata: unknown): boolean {
  if (!object(metadata) || !object(metadata.pipelineRoute) || metadata.pipelineRoute.kind !== "narrative"
    || !object(metadata.builtinCharacterSelection) || metadata.builtinCharacterSelection.mode !== "none"
    || !Array.isArray(metadata.characters) || metadata.characters.length !== 0) return false;
  const brief = metadata.brief;
  return object(brief) && brief.videoModelId === "happywan" && typeof brief.character === "string"
    && /^(?:none|无|无人|无人物|无角色)$/iu.test(brief.character.trim())
    && (brief.characters === undefined || Array.isArray(brief.characters) && !brief.characters.length);
}

export const negativePortrait = (v: unknown): boolean => typeof v === "string"
  && /^(?:无(?:人物|角色)出场[，,](?:(?:本字段)?不适用(?:[，,]无定妆照路径)?|无定妆照)|无定妆照|不适用|无角色|全片无人|NONE|N\/A)[。.]?$/iu.test(v.trim());

export function noCastFormatView(shot: unknown): unknown {
  if (!object(shot) || !negativePortrait(shot.portraits) || !object(shot.fields)
    || !negativePortrait(shot.fields.portraits)) return shot;
  for (const source of [shot, shot.fields]) {
    if (typeof source.character !== "string"
      || !/^(?:本镜|画面|全片)?无(?:任何|人类)?(?:人物|角色)(?:出场|[，,。；;]|$)/u.test(source.character.trim())) return shot;
    // The native shot normalizer uses the exact string NONE for an empty cast.
    if (source.characterRef && source.characterRef !== "NONE" && !(typeof source.characterRef === "string"
      && /^[^:/\\\n]+:\s*PENDING_GENERATION$/u.test(source.characterRef))) return shot;
    if (source.portraitBindings || source.referenceImageUrls || source.portraitPath) return shot;
  }
  // Only the path-format validator receives this view. The real fields stay
  // present for completeness, semantic review, contract binding and G8.
  return { ...shot, portraits: undefined };
}
