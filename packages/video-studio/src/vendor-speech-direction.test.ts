import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSpeechDirection, type SpeechDirection } from "./speech-direction.js";
import {
  installVendorAudioDisciplineBridge, installVendorDurationProjectionBridge,
  installVendorPhase3FusionBridge, withVendorDurationProjectionScope,
} from "./vendor-compat.js";

const vendor = createRequire(import.meta.url);
const { ScriptGenerator } = vendor("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-generator.js");
const { ScriptValidator } = vendor("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-validator.js");
const { PromptFusionAgent } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const { Phase3PromptFusion } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/phases/phase-3-prompt-fusion.js");
const english = resolveSpeechDirection({ character: "none", language: "en" }, "使用英文旁白");
const actor = resolveSpeechDirection({ language: "中文" }, "不要旁白。要有角色对白。");
const story = '原文不改\n- 语言：中文\n2. 每个场景必须有台词（原话）\n角色直接对镜头说话';
const template = { structure: { acts: [] } };
const line = "Keep going.";
const intent = { metadata: {
  title: "新的一天", target_duration: 20, _originalStoryText: story,
  _prd: { scenePlan: { scenes: [{ sceneId: "opening", dialogue: line }, { sceneId: "ending", dialogue: "" }] } },
}, constraints: {}, parsed: { primary_mode: "dramatic" } };
const restores: Array<() => void> = [];
beforeEach(() => {
  restores.push(installVendorDurationProjectionBridge());
  restores.push(installVendorAudioDisciplineBridge({ clause: "【音频纪律】保留原声", negativeTerms: "no background music" }));
});
afterEach(() => { while (restores.length) restores.pop()!(); });

describe("current Studio speech directions on the native screenplay and fusion paths", () => {
  it("keeps source and PRD untouched and uses separate rules on concurrent script calls", async () => {
    const initial = structuredClone(intent);
    const script = Object.assign(Object.create(ScriptGenerator.prototype), { config: { timeout: 5000 },
      llmEngine: { generate: vi.fn(async () => ({ success: true,
        content: JSON.stringify({ meta: { title: "新的一天" }, structure: { scenes: [{ scene_id: "S1" }] } }) })) } });
    const validator = new ScriptValidator();
    const render = (speechDirection: SpeechDirection) => withVendorDurationProjectionScope({ speechDirection }, async () => {
      await Promise.resolve();
      const prompt = script._buildGenerationPrompt(intent, template);
      await script._callLLM(prompt);
      expect(validator._isVoiceoverAllowed({ meta: { _metadata: { voiceoverAllowed: !speechDirection.narration } } }))
        .toBe(speechDirection.narration);
      return prompt;
    });
    const [narration, dialogue] = await Promise.all([render(english), render(actor)]);
    expect(narration).toContain("- 语言：en");
    expect(narration).toContain("只使用画外旁白");
    expect(dialogue).toContain("- 语言：zh");
    expect(dialogue).toContain("禁止旁白（Voiceover）");
    for (const prompt of [narration, dialogue]) {
      expect(prompt).toContain(story);
      expect(prompt).toContain(JSON.stringify(intent.metadata._prd.scenePlan.scenes));
      expect(prompt.replace(story, "")).not.toMatch(/每个场景必须有台词|不能旁白|而不是说出来/);
      const call = script.llmEngine.generate.mock.calls.find(([value]: string[]) => value === prompt);
      expect(call[1].systemPrompt).toContain(prompt === narration ? english.instruction : actor.instruction);
      expect(call[1].systemPrompt).not.toContain("台词宁少勿多");
    }
    expect(intent).toEqual(initial);
    expect(script._buildGenerationPrompt(intent, template)).toContain("（不能旁白）");
  });

  it("keeps the frozen silence contract even with a positive default", async () => {
    const script = Object.create(ScriptGenerator.prototype);
    await withVendorDurationProjectionScope({ speechPolicy: "none", speechDirection: english }, () => {
      const prompt = script._buildGenerationPrompt({ ...intent, metadata: { title: "风景", target_duration: 20 } }, template);
      expect(prompt).toContain("冻结声音策略");
      expect(prompt).not.toContain(english.instruction);
      expect(script._resolveVoiceoverPolicy(intent).allowed).toBe(false);
    });
  });

  it.each([english, actor, resolveSpeechDirection({})])("preserves the current shot through fusion, fill and refinement ($language)", async speechDirection => {
    restores.push(installVendorPhase3FusionBridge());
    const agent = new PromptFusionAgent({});
    const originalSemantic = agent._semanticPass;
    const originalChecker = agent.consistencyChecker;
    const originalRule = agent._getSystemPrompt();
    const words = speechDirection.language === "zh" ? "接着走。" : line;
    const shot = { shotId: "S1", duration: 8, scene: story, dialogue: words,
      dialogueBlocks: [{ speaker: speechDirection.dialogue ? "小林" : "旁白", line: words }] };
    // Exercise the installed bridge with a private receiver, replacing only
    // model transport and checkpoint writes with local captures.
    agent._callLLM = async () => ({ result: { picks: [] } });
    const captured: Record<string, string> = {};
    agent.process = async function(this: typeof agent) {
      const audio = "雨水打在树叶上。";
      const checked = (dialogue: unknown) => this.consistencyChecker.autoFix({
        shotId: "S1", fields: Object.freeze({ dialogue, audio }),
      }).fields;
      for (const dialogue of ["无台词", "本镜无对白。", "无台词，仅保留现场风声"]) {
        expect(checked(dialogue)).toMatchObject({ dialogue, audio });
      }
      for (const dialogue of [words, "无台词，随后喊了一声。", [{ speaker: "小林", text: "无台词" }]]) {
        expect(checked(dialogue)).toMatchObject({ dialogue, audio: "人声对话清晰可辨，" + audio });
      }
      expect(this.consistencyChecker).not.toBe(originalChecker);
      captured.system = this._getSystemPrompt();
      captured.batch = this._buildBatchPrompt([shot], "16:9", [], {});
      captured.fill = this._buildFillPrompt(shot, ["dialogue", "audio"], {}, "16:9", []);
      const prompt = this._assembleStandardPrompt(shot, { dialogue: words, scene: "雨落在树梢上。" }, "16:9");
      captured.prompt = prompt;
      captured.semantic = this._semanticPass._buildPrompt(prompt, shot);
      return { shots: [{ ...shot, prompt }] };
    };
    const receiver = {
      agents: { promptFusion: agent }, budgetRemaining: () => 60_000, checkBudget: () => true,
      cloneShots: structuredClone, mergeShots: (_base: unknown, after: unknown) => after,
      _checkDialogueTiming: async (shots: unknown) => shots, saveCheckpoint: vi.fn(), log: vi.fn(),
    };
    const result = await withVendorDurationProjectionScope({ speechDirection }, () =>
      Phase3PromptFusion.prototype.execute.call(receiver, { result: {}, shots: [shot], adaptedBlueprint: {} }));
    expect(result.success).toBe(true);
    expect(result.shots[0]._workloomFusion.speechDirectionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(captured.batch).toContain(story);
    expect(captured.fill).toContain(story);
    expect(captured.prompt).toContain(words);
    expect(captured.semantic).toContain(captured.prompt!);
    for (const value of Object.values(captured)) {
      expect(value).toContain("逐字发声");
      expect(value.replace(story, "")).not.toMatch(/旁白出现即废稿|不要画外音|角色直接对镜头说话|全部字段必须使用中文输出|全部中文（|每个字段只写中文正文/);
    }
    expect(captured.batch).toContain("没有台词时");
    expect(captured.system).toContain(speechDirection.narration ? "画外旁白" : "禁止旁白");
    expect(agent._getSystemPrompt()).toBe(originalRule);
    expect(agent._semanticPass).toBe(originalSemantic);
    expect(agent.consistencyChecker).toBe(originalChecker);
    expect(originalChecker._checkDialogueAudio({ dialogue: "无台词", audio: "雨水" })).toHaveLength(1);
  });
});
