/** Native RuleRepairer appends a stock outfit and camera path regardless of
 * the selected wardrobe and timing. A null repair leaves the issue open for
 * native rechecking, model repair where applicable, and the existing gates.
 * The last-round fallback also calls _generateDefault directly. */
export function needsPortraitAuthoring(field: unknown, method: "_generateDefault" | "_completeElements"): boolean {
  return field === "costume" || field === "camera_movement"
    || (method === "_generateDefault" && field === "scene");
}

/** Supply the actual field requirements during both fusion and fill, without
 * inventing a wardrobe layer, motion, or time interval on the model's behalf. */
export function portraitFieldGuidance(visible: boolean, duration: unknown): string {
  const end = typeof duration === "number" && Number.isFinite(duration) && duration > 0
    ? duration + "秒" : "本镜结束";
  return "\n填写对应字段时，scene 和 director_instruction 只用本镜的自然语言描述，不复制结构键、场次编号或相邻场景。"
    + "camera_movement 用100至150字按本镜摄影方案写明机位、运动方向和起落幅，标明从0秒到" + end
    + "的连续时间分配，与动作和时间轴一致。静止时写明固定机位，运动时说明实际速度（慢速、快速或带单位的数值），不得擅加推镜、停格或套用示例时间。"
    + (visible ? "costume 用40至100字按生效造型说明上衣、内搭、下装、鞋履的实际穿着及可见范围。未穿、不适用或未入镜的部分如实注明，不为分层新增衣物。" : "");
}
