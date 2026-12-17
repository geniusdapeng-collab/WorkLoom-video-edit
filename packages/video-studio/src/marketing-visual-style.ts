import { splitShotAssertions } from "./shot-intent.js";

type RecordValue = Record<string, unknown>;
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const record = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};

// The shot parser handles the shared negative blocks and clauses. Reference
// instructions also have negations such as “不参考” that are not shot actions.
const excluded = /不|勿|拒绝|禁|避免|排除|取消|撤销|否决|驳回|并非|而非|未要求|未指定|无须|反例|负面|示例|模板|\b(?:exclude|reject|instead of|rather than)\b/iu;
const request = /(?:参考|借鉴|参照|致敬|仿照|类似|对标|\b(?:reference|inspired by|style of)\b)\s*[：:]?\s*(?:选用?|使用|采用|电影|影片|广告|导演|摄影师)?\s*(.+)/iu;

/** Only the selected customer fields can name a reference. Never infer one
 * from a generated story, discovery example or another key inside style. */
export function marketingVisualStyle(metadata: RecordValue) {
  const brief = record(metadata.brief);
  const direction = text(brief.visualStyle) || text(brief.style) || text(record(brief.style).primary);
  const requirements = Array.isArray(brief.requirements) ? brief.requirements : [brief.requirements];
  const sources = [metadata.customerOriginalIntent, brief.description, ...requirements, direction];
  const targets: string[] = [], rejected: string[] = [];
  for (const value of sources) {
    // The title itself can contain negation or punctuation. Keep it opaque
    // while separating instructions, then match the whole title, not a prefix.
    const titles: string[] = [];
    const masked = text(value).replace(/《[^》]+》/gu, title => "《" + (titles.push(title) - 1) + "》")
      .replace(/、(?=《)/gu, "与").replace(/而非|而不是/gu, "；不参考");
    const { positive, negative } = splitShotAssertions(masked);
    const collect = (clause: string, negative: boolean) => {
      const target = request.exec(clause)?.[1] ?? (value === direction && /^《\d+》(式|的)/u.test(clause) ? clause : "");
      if (!target) return;
      const list = negative || excluded.test(clause) ? rejected : targets;
      if (!target.startsWith("《")) list.push(target.trim());
      for (const [, index] of target.matchAll(/(?:^|[与和及/])《(\d+)》/gu)) list.push(titles[Number(index)]!);
    };
    for (const clause of positive.split(/[；。！？!?]/u)) collect(clause.trim(), false);
    for (const clause of negative) collect(clause, true);
  }

  const requested = (name: string, title = false): boolean => {
    const matches = (target: string) => target.startsWith("《") ? title && target === "《" + name + "》"
      : target.startsWith(name) && /^(?:$|的|式|风格|广告|[.，,；;\s])/u.test(target.slice(name.length));
    return Boolean(name) && targets.some(matches) && !rejected.some(matches);
  };
  const withoutUnrequestedDirectors = (style: string): string => style.replace(
    /(?:参考|借鉴|参照|致敬|仿照|类似|对标)\s*(?:导演|摄影师)?\s*((?:[\p{Script=Han}]{1,8}·){1,3}[\p{Script=Han}]{1,10}?|[\p{Script=Han}]{2,6}?(?=式))(?:式的?|的|(?=[，,。；;、\s]|$))/gu,
    (match, name: string) => requested(name) ? match : "",
  ).replace(/^(?!.*(?:参考|借鉴|参照|致敬|仿照|类似|对标))((?:[\p{Script=Han}]{1,8}·){1,3}[\p{Script=Han}]{1,10}?)(?:式的?|的|$)/u,
    (match, name: string) => requested(name) ? match : "");
  const withoutUnrequestedTitles = (style: string): string => style.replace(
    /(?:(?:参考|借鉴|参照|致敬|仿照|类似|对标)\s*)?《([^》]+)》(的|式的?)?/gu,
    (match, name: string, modifier?: string) => requested(name, true) ? match
      : modifier ? "" : match.replace(/《[^》]+》/u, "外部作品"),
  );
  return { direction, requested, withoutUnrequestedDirectors, withoutUnrequestedTitles };
}
