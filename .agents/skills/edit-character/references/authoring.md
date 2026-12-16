# 让人物能进入镜头

先查重。ID 使用稳定的小写英文标识，不能把同名、近似脸或新衣服当成新身份。真人和虚构角色分别建档。用户尚无成套图片时，可先把整理好的人设保存为私有草稿，继续补图，直到符合正式入库规范。

## 从自述到可拍的人设

整理一段本人看得懂的小传。选出他最在乎的事、日常行为、说话习惯和一两个有张力的细节。把职业年限与经历注明来源和时间，写明哪些是本人原话，哪些是表演建议。示例人物李大鹏用两杯手冲做对比，也会把咖啡留给朋友慢慢喝。拍工作细节和露营时，同一个人可以有不同表现。未经本人提供，不把示例写入新角色。

将身份和履历分别放进 identity、biography。persona 可包括 archetype、coreTraits、motivation、tone、speakingStyle、sceneBehavior、behavioralRules、interests 和 continuityRules。用真实动作或表达举例，标注不可编造的经历、成绩和背书。appearance 记录可见外貌，wardrobe 只写本造型实际穿着。避免为每条片强塞履历、口头禅或品牌信息。

## 准备定妆照

同一人、同一造型，至少正面 front、四分之三侧面 threeQuarter、近景 closeup、侧面 side。逐张打开核对，拒绝重复、拼图、截图缩略图和伪造角度。每张大于 50,000 字节。真人使用可解码 JPEG。需要转码时保留源文件，记录原图摘要，核对方向、脸部与眼镜，清除不必要的位置元数据。不要用重复图、后期放大或改扩展名凑数。

用户要求生成时，先核对真人肖像使用范围、可用图像服务与费用。用用户授权的图像工具逐角度生成干净、无字、无道具的同造型照片，核对每张输出与参考照片。虚构人物可使用 Edit 的 `scripts/tools/portrait-agent.mts`，先读其用法，按真实来源登记。真人生成图明确注明合成来源，不能登记成未经改动的本人原照。无法验证时保留草稿，不把草稿设成可用演员。

## 输入示例

这是虚构人物的示例结构。使用实际文件，真实审核通过后才把 reviewed 改为 true。图片路径相对输入文件或使用绝对路径。

```json
{
  "id": "lin-xia",
  "name": "林夏",
  "aliases": ["小夏"],
  "kind": "generated",
  "identity": {"occupation": "虚构的陶艺师"},
  "appearance": {"face": "圆脸", "hair": "黑色齐耳短发"},
  "biography": ["林夏经营一家虚构的陶艺工作室。"],
  "persona": {
    "tone": "慢声慢气，愿意讲失败的作品",
    "coreTraits": ["肯钻研，允许作品保留手作的痕迹"],
    "sceneBehavior": {"work": "先转一下杯子，看过杯沿再开口。"},
    "behavioralRules": ["不虚构真实奖项或顾客评价。"]
  },
  "wardrobe": {"name": "灰蓝围裙", "detail": "白色棉衬衣、灰蓝围裙、深灰长裤和棕色平底鞋"},
  "portraits": {"front": "front.jpg", "threeQuarter": "threeQuarter.jpg", "closeup": "closeup.jpg", "side": "side.jpg"},
  "source": "pure-t2i",
  "rights": "仅作输入结构示例，实际填写生成来源、使用权及核验依据",
  "reviewed": false
}
```

真人使用 kind 为 authorized-real、source 为 real-authorized，核实许可后写入 consent 为 true 和真实 rights。真人更新也保留有效依据。新增可选角度须符合本检出支持的名称。按需填写 happyWanAngles，先列四个核心角度，顺序与真实文件一致。带电脑、道具或特殊姿态的图片可单独存档，按具体镜头选择，不把所有图片无差别传给模型。

纯人设更新可只交修改字段。换装或换图时一起提交完整服装和整套新图。切回既有版本用只含 activateVersion 和所需授权字段的输入，核查该版本的服装与绑定。历史任务已经封存的 ID、图片和版本不能改写。
