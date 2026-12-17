import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../vendor/supermickey/hyperreality-system/", import.meta.url));
const native = createRequire(import.meta.url);

describe("anonymous creative references", () => {
  it("scans native JavaScript for director examples, named works and instructions to add them", () => {
    const conflicts: string[] = [];
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(name =>
      name.endsWith(".js") && !/(?:^|\/)(?:tests?|node_modules)\/|\.test\.js$/u.test(name));
    expect(files).toContain("skills/creative-theme-generator/index.js");
    expect(files).toContain("engines/production-engine/agents/prompt-fusion-agent.js");
    const seed = /是枝裕和|小津|贾樟柯|王家卫|张艺谋|维伦纽瓦|诺兰|卡梅隆|斯皮尔伯格|《(?!\[)[^《》\n]+》|必须点名.*导演|影片名称必须带|Apple新春短片/u;
    for (const file of files) {
      const lines = readFileSync(root + file, "utf8").split("\n");
      lines.forEach((source, index) => {
        if (/^\s*(?:\/\/|\*)/u.test(source)) return;
        // These are lookup keys for explicit input and internal routing, never examples.
        if (file.endsWith("/creative-intensity-engine.js") && /^\s*'维伦纽瓦': 0\.9, '诺兰': 0\.9, '王家卫': 0\.9,/u.test(source)) return;
        if (file.endsWith("/cinematography-skill-router.js") && /^\s*(?:'[^']+': '|\[\/|return \{ director: ')/u.test(source)) return;
        const line = source.replace("《古籍神话》实为示例世界往事的记录", "");
        if (seed.test(line)) conflicts.push(file + " line " + (index + 1));
      });
    }
    expect(conflicts).toEqual([]);
  });

  it("uses camera directions across intensity levels even when given a director as input", () => {
    const { CreativeIntensityEngine } = native(root + "engines/script-engine/core/creative-intensity-engine.js");
    const engine = new CreativeIntensityEngine();
    expect(engine.parse("诺兰")).toBe(0.9);
    const levels = [0, 0.3, 0.5, 0.7, 0.85, 1];
    for (const level of levels) {
      expect(engine.generateCapabilityInstruction("camera", level).instruction).not.toMatch(/诺兰|维伦纽瓦|王家卫|《/u);
    }
    expect(engine.generateEngineConfigs(1).productionEngine.creativeInstructions).toContain("尺度差构图");
  });

  it("takes the anonymous reference defaults through the native production specification builder", () => {
    const { RequirementDiscoveryEngine } = native(root + "engines/requirement-discovery-engine.js");
    const { ProductionSpecificationAgent } = native(root + "engines/prd-generator/agents/agent-3-production-specification.js");
    const discovery = new RequirementDiscoveryEngine()._fastMode({ type: "商业广告" });
    const prompt = new ProductionSpecificationAgent()._buildPrompt(discovery, {});
    expect(prompt).toContain("本片可执行的构图与镜头运动");
    expect(prompt).not.toMatch(/《|导演名|Apple/u);
  });
});
