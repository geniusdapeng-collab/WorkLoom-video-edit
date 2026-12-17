import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const native = createRequire(import.meta.url);
const dir = "../../../vendor/supermickey/hyperreality-system/engines/field-quality/";
const { RuleChecker, flattenShot, MAX_TOTAL_CHARS } = native(dir + "field-check-agent.js");
const { RuleRepairer, LLMRepairer, PRD } = native(dir + "field-repair-agent.js");
const checker = new RuleChecker(), repair = new RuleRepairer();
type Row = Record<string, unknown>;
type Issue = { fieldEn: string; description: string; suggestion: string; issueType: string; severity: string };
const transition = "入镜：承接上镜天光左移与水声尾音，柔化叠化约0.3秒，方向一致；出镜：本镜3.6–5.0秒内亮斑向左移至窗沿，切镜至下一镜的同一处亮斑。";
const original = {
  character: "无角色出场，本镜为静物空镜；画面不出现人物、手、人体局部或动物。",
  portraits: "NONE", bright_constraint: "窗沿和玻璃明亮清晰，暗部保留层次不死黑。",
  character_constraint: "零人物：仅玻璃和窗沿入画，禁止出现人物、手部或任何物体分身重复。",
  transition,
};
function card(change: Row = {}) {
  return flattenShot({ characterRef: "NONE", characters: [], fields: { ...original, ...change } });
}
const issues = (shot: Row, ...names: string[]): Issue[] =>
  checker.check(shot).filter((i: Issue) => names.includes(i.fieldEn));
const constraints = (shot: Row) => issues(shot, "bright_constraint", "character_constraint", "portraits");

describe("native field repair for explicitly unoccupied shots", () => {
  it.each([
    original.character,
    "无角色出场，不适用；本镜为纯空镜，画面内无人物、无手、无人体局部，也无动物入画。",
    "无人物出镜；画面主体仅为桌面、花瓶与玻璃，不含人物、人体局部或动物。",
    "无人物角色出场，不新增、猜测或替换任何出镜人物，无手部与人体局部；画面主体为玻璃。",
    "全片无人",
  ])("keeps both authored constraints and the NONE portrait for %s", character => {
    const shot = card({ character });
    const before = structuredClone(shot);
    expect(constraints(shot)).toEqual([]);
    const { repaired, actions } = repair.repair(shot, { issues: constraints(shot) },
      new PRD({ characters: [{ name: "另一镜的演员" }] }));
    expect(actions).toEqual([]);
    expect(repaired).toEqual(before);
    expect(shot).toEqual(before);
  });

  it.each([
    { character: "真人演员站在窗前。" }, { character: "无角色出场，但随后演员入镜。" },
    { character: "无人物角色出场景别为特写" }, { character: "无角色出场，a person walks in" },
    { characters: ["actor"] }, { characterRef: "actor" }, { character_ref: "actor" },
    { characterRef: undefined }, { characters: undefined }, { portraits: undefined },
    { portraits: ["image://actor"] }, { portraitBindings: [{}] }, { portraitPath: "actor.jpg" },
    { _workloomNarrativePortrait: { visible: true } }, { fields: { ...original, portraits: "actor.jpg" } },
    { fields: { ...original, character: "模特走向镜头" } }, { brightConstraint: "旧稿" },
  ])("retains the ordinary checks on ambiguous or contradictory evidence %#", change => {
    const shot = { ...card(), ...change };
    const found = constraints(shot);
    expect(found).toContainEqual(expect.objectContaining({ description: "明亮约束缺少要素：面部明亮" }));
    expect(found).toContainEqual(expect.objectContaining({ description: "角色约束缺少要素：单角色限制" }));
  });

  it("repairs missing fields without introducing a subject and leaves content checks active", () => {
    const shot = card({ bright_constraint: "", character_constraint: "" });
    const found = constraints(shot);
    expect(found.map(i => i.issueType)).toEqual(["missing", "missing"]);
    const { repaired } = repair.repair(shot, { issues: found });
    expect(repaired.bright_constraint).not.toMatch(/面部|face/u);
    expect(repaired.character_constraint).toContain("无人物");
    expect(repaired.fields.character_constraint).toBe(repaired.characterConstraint);
    expect(constraints(repaired)).toEqual([]);
    const incomplete = card({ bright_constraint: "窗沿完整呈现，窗下暗处的水珠保留细节。", character_constraint: "仅保留窗沿与水面，明暗层次始终一致。" });
    const diagnostics = constraints(incomplete);
    expect(diagnostics).toContainEqual(expect.objectContaining({ description: "明亮约束缺少要素：亮度要求、可见性" }));
    expect(diagnostics).toContainEqual(expect.objectContaining({ fieldEn: "character_constraint", severity: "major" }));
    expect(JSON.stringify(diagnostics)).not.toMatch(/面部|指定角色|face/u);
    expect(constraints(card({ bright_constraint: "明亮可见" }))).toContainEqual(expect.objectContaining({ issueType: "under_length" }));
    expect(constraints(card({ character_constraint: "仅出现指定角色一人，禁止分身克隆。" })))
      .toContainEqual(expect.objectContaining({ issueType: "conflict", severity: "major" }));
  });

  it("does not apply obsolete cast diagnostics or mandate faces in a semantic repair", async () => {
    const shot = card({ character_constraint: "本镜无任何出镜角色；不新增人物、手或人体局部，禁止人物分身。" });
    const obsolete = constraints({ ...shot, characters: ["actor"] });
    expect(repair.repair(shot, { issues: obsolete }).actions).toEqual([]);
    const prompts: string[] = [];
    const engine = new LLMRepairer({ reason: async (text: string) => {
      prompts.push(text);
      return { success: true, content: '{"repaired_fields":{}}' };
    } });
    const fields = ["bright_constraint", "character_constraint"];
    const report = { issues: fields.map(fieldEn => ({ fieldEn, severity: "major", description: "与场景冲突" })) };
    await Promise.all([shot, { ...shot, characters: ["actor"] }].map(view => engine.repair(view, report, new PRD({}))));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toMatch(/面部明亮|仅出现\/只出现指定角色/u);
    expect(prompts[0]).toContain("无人物");
    expect(prompts[1]).toContain("面部明亮");
    expect(prompts[1]).toContain("单角色限制");
  });
});

describe("native transition length", () => {
  it.each([transition, "未描述类型的完整入镜与出镜说明".repeat(5), "叠化" + "光".repeat(47) + "🌙落在窗沿。"])(
    "retains the entire transition and its diagnostics during unrelated repairs %#", text => {
      const shot = card({ transition: text, camera_movement: "镜头对准窗台。" });
      const found = issues(shot, "transition", "camera_movement");
      expect(found).toContainEqual(expect.objectContaining({ fieldEn: "transition", issueType: "over_length", severity: "minor" }));
      const { repaired, actions } = repair.repair(shot, { issues: found });
      expect(actions.some((a: Issue) => a.fieldEn === "camera_movement")).toBe(true);
      expect([repaired.transition, repaired.fields.transition]).toEqual([text, text]);
      expect(issues(repaired, "transition")).toEqual(found.filter(i => i.fieldEn === "transition"));
    });

  it("retains semantic repairs including the suffix and still enforces the aggregate budget", async () => {
    const text = transition + "与下一镜落点一致。";
    const llm = new LLMRepairer({ reason: async () => ({ success: true, content: JSON.stringify({ repaired_fields: { transition: text } }) }) });
    const shot = card(), report = { issues: [{ fieldEn: "transition", severity: "major", description: "落点冲突" }] };
    const { repaired, actions } = await llm.repair(shot, report, new PRD({}));
    expect(actions).toMatchObject([{ fieldEn: "transition", before: transition, after: text }]);
    expect([repaired.transition, repaired.fields.transition, shot.fields.transition]).toEqual([text, text, transition]);
    expect(issues(repaired, "transition")).toContainEqual(expect.objectContaining({ issueType: "over_length" }));
    expect(issues({ transition: "硬切" + "光".repeat(48) }, "transition")).toEqual([]);
    const long = card({ transition: "硬切" + "光".repeat(MAX_TOTAL_CHARS) });
    expect(issues(long, "_total")).toContainEqual(expect.objectContaining({ severity: "major", issueType: "over_length" }));
  });
});
