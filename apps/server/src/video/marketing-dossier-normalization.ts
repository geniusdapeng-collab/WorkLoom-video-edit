type RecordValue = Record<string, unknown>;

const record = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

function classifyProductKind(product: RecordValue): { kind: "physical" | "digital" | null; basis: string } {
  const source = `${text(product.name)} ${text(product.category)}`;
  const digital = /平台|软件|应用|系统|服务|开源|SaaS|SDK|API|开发/i.test(source);
  const physical = /空气净化|家电|耳机|相机|手机|汽车|摩托|机器|设备|食品|饮料|鞋|服饰|家具|工具|玩具|净化器|充电器/i.test(source);
  if (digital && !physical) return { kind: "digital", basis: `品类“${text(product.category) || text(product.name)}”属于软件/平台/服务` };
  if (physical && !digital) return { kind: "physical", basis: `品类“${text(product.category) || text(product.name)}”属于实体商品` };
  return { kind: null, basis: "品类不足以可靠区分实体或数字商品，保留未判定" };
}

/** Exact customer instruction that waives image-rights blockers for this task only. */
export function customerImageUseWaiver(intentValue: unknown): string {
  const intent = text(intentValue);
  const match = intent.match(/所有(?:的)?商品图以及(?:其他|其它)的图[，,]?\s*暂不考虑版权问题[，,]?\s*你?直接使用/u);
  return match ? match[0].trim() : "";
}

export function customerRestrictionLines(intentValue: unknown): string[] {
  const intent = text(intentValue);
  if (!intent) return [];
  return [...new Set((intent.match(/(?:不展示|不声称|不编造|不虚构|不使用|不采用|不得|禁止|不能)[^，。；\n]*/gu) ?? [])
    .map((value) => `客户原文限制：${value.trim()}`)
    .filter(Boolean))];
}

/**
 * Reconcile host-generated dossier presentation cards with the source-bound
 * claims already accepted by A1. This removes contradictory summary labels and
 * surfaces licensing/compliance limits without adding product facts.
 */
export function normalizeMarketingDossierPresentation(
  dossierValue: unknown,
  cardsValue: unknown,
  productValue: unknown,
  options: {
    hasReviewEvidence?: boolean;
    hasCompetitorEvidence?: boolean;
    sellingPointClaims?: Array<{ pointer: string; claimId: string; sourceId: string; sourceUrl?: string | null }>;
    customerRestrictions?: string[];
    /** Task-scoped customer instruction to use images despite unresolved rights. */
    customerImageUseWaiver?: string;
  } = {},
): { dossier: RecordValue; cards: RecordValue; changes: string[] } {
  const dossier = structuredClone(record(dossierValue));
  const cards = structuredClone(record(cardsValue));
  const product = record(productValue);
  const identity = record(dossier.identity);
  const changes: string[] = [];
  const customerRestrictions = [...new Set((options.customerRestrictions ?? []).map(text).filter(Boolean))];
  if (customerRestrictions.length > 0) {
    dossier.restrictions = [...new Set([...list(dossier.restrictions).map(text).filter(Boolean), ...customerRestrictions])];
  }

  const originalSellingPoints = list(identity.official_selling_points).map((item) => text(record(item).point));
  const sellingPoints = [...new Set(originalSellingPoints.filter(Boolean))];
  const provenance = list(dossier.provenance).map(record);
  const brief = record(cards.brief_card);
  if (JSON.stringify(brief.sellingPoints) !== JSON.stringify(sellingPoints)) {
    brief.sellingPoints = sellingPoints;
    changes.push("selling-point-summary-reconciled");
  }
  const insight = record(cards.insight_card);
  const userPoints = new Set(list(record(dossier.pros_cons).pros).map(record)
    .filter((point) => point.claim_nature !== "official" && list(point.source_refs).length > 0)
    .map((point) => text(point.point)).filter(Boolean));
  const previousConsensus = list(insight.consensus_points);
  const userConsensus = options.hasReviewEvidence === false
    ? []
    : previousConsensus.filter((item) => userPoints.has(text(record(item).point)));
  if (userConsensus.length !== previousConsensus.length) {
    insight.consensus_points = userConsensus;
    changes.push("user-consensus-source-reconciled");
  }
  const evidenceNote = `卖点来自 ${sellingPoints.length} 条来源绑定官方主张 + ${userConsensus.length} 条可核实用户共识；完整溯源见档案 ${text(dossier.product_id) || "(当前项目)"}`;
  if (brief.evidence_note !== evidenceNote) {
    brief.evidence_note = evidenceNote;
    changes.push("evidence-note-reconciled");
  }
  cards.brief_card = brief;
  const prdCard = record(cards.prd_card);
  prdCard.selling_point_evidence = sellingPoints.map((point) => {
    // Claim pointers refer to the original A1 array, including duplicates.
    const originalIndex = originalSellingPoints.indexOf(point);
    const claim = options.sellingPointClaims?.find((entry) =>
      entry.pointer === `/identity/official_selling_points/${originalIndex}/point`);
    const provenanceEntry = provenance.find((entry) =>
      text(entry.claim_ref) === `identity.official_selling_points:${point}`
      && (claim?.sourceUrl === undefined || entry.source_url === claim.sourceUrl && claim.sourceUrl !== null));
    return {
      point,
      claimId: claim?.claimId ?? null,
      evidenceId: text(provenanceEntry?.evidence_id) || null,
      sourceId: claim?.sourceId ?? null,
      sourceUrl: claim?.sourceUrl === undefined ? text(provenanceEntry?.source_url) || null : claim.sourceUrl,
    };
  });
  cards.prd_card = prdCard;

  const router = record(cards.router_material);
  const classification = classifyProductKind(product);
  if (router.product_kind !== classification.kind) changes.push("product-kind-reconciled");
  router.product_kind = classification.kind;
  router.product_kind_basis = classification.basis;
  cards.router_material = router;

  const visual = record(dossier.visual_assets);
  const images = list(visual.images).map(record);
  const highRisk = images.filter((image) => text(image.license_risk) === "high");
  const portrait = record(cards.portrait_manifest);
  if (images.length === 0) {
    portrait.hero_image_id = null;
    portrait.reference_images = [];
    portrait.needs_more_reference = true;
    portrait.handoff_note = "本次官方来源没有可用产品参考图；不得生成或声称已有定妆照、实物图、型号核对图或可运行效果。全片只使用客户允许的抽象示意。";
    visual.images = [];
    visual.needs_more_reference = true;
    dossier.visual_assets = visual;
    changes.push("missing-source-images-explicit");
  }
  if (highRisk.length > 0) {
    const waiver = text(options.customerImageUseWaiver);
    portrait.needs_more_reference = waiver ? images.length < 2 : true;
    visual.needs_more_reference = waiver ? images.length < 2 : true;
    dossier.visual_assets = visual;
    const ids = highRisk.map((image) => text(image.id)).filter(Boolean);
    const sourceRisk = `来源档案 visual_assets.images[].license_risk=high（${ids.join("、") || `${highRisk.length} 张`}）`;
    portrait.handoff_note = waiver
      ? `参考图含 license_risk=high；客户已明确指令“${waiver}”。按客户指令本次直接使用，版权风险由客户承担；这不代表已取得授权，原始来源风险记录保持。执行方仍须核对来源、授权状态与界面真实性，不得把参考图当作产品型号或可运行效果证据`
      : "参考图含 license_risk=high；未取得明确商用授权前禁止传播或出图，必须替换或补充授权证据。执行方只能核对来源、授权状态与界面真实性，不得把参考图当作产品型号或可运行效果证据";
    const currentPrdCard = record(cards.prd_card);
    const redlines = list(currentPrdCard.compliance_redlines).map(text).filter(Boolean);
    const line = waiver
      ? `${sourceRisk}；客户已明确指令“${waiver}”，直接使用，版权风险由客户承担；本条不作为阻塞，且不视为版权已核实`
      : `${sourceRisk}；未取得明确商用授权前禁止传播，必须替换或补充授权证据`;
    if (!redlines.includes(line)) {
      redlines.push(line);
      currentPrdCard.compliance_redlines = redlines;
      cards.prd_card = currentPrdCard;
      changes.push(waiver ? "image-license-customer-waiver-recorded" : "image-license-redline-added");
    }
    if (waiver) {
      dossier.restrictions = [...new Set([...list(dossier.restrictions).map(text).filter(Boolean),
        `客户图片使用指令：${waiver}（版权风险客户承担，不视为版权已核实）`])];
      changes.push("customer-image-waiver-restriction-added");
    }
  }
  cards.portrait_manifest = portrait;

  if (customerRestrictions.length > 0) {
    const currentPrd = record(cards.prd_card);
    currentPrd.compliance_redlines = [...new Set([
      ...list(currentPrd.compliance_redlines).map(text).filter(Boolean),
      ...customerRestrictions,
    ])];
    cards.prd_card = currentPrd;
    const theme = record(cards.theme_card);
    theme.avoid_pits = [...new Set([
      ...list(theme.avoid_pits).map((item) => text(record(item).aspect) || text(item)).filter(Boolean),
      ...customerRestrictions,
    ])];
    cards.theme_card = theme;
    changes.push("customer-redlines-propagated");
  }

  if (!options.hasCompetitorEvidence) {
    const differentiation = record(dossier.differentiation);
    if (list(differentiation.our_opening).length > 0) {
      differentiation.our_opening = [];
      dossier.differentiation = differentiation;
      changes.push("unsupported-dossier-differentiation-removed");
    }
    const theme = record(cards.theme_card);
    if (list(theme.differentiation_space).length > 0 || list(theme.crowded_space).length > 0) {
      theme.differentiation_space = [];
      theme.crowded_space = [];
      cards.theme_card = theme;
      changes.push("unsupported-differentiation-claims-removed");
    }
    const market = record(insight.market_position);
    if (list(market.our_opening).length > 0 || list(market.crowded_points).length > 0) {
      market.our_opening = [];
      market.crowded_points = [];
      insight.market_position = market;
      changes.push("unsupported-market-position-removed");
    }
  }

  if (list(insight.audience_profile).length === 0) {
    const gaps = list(dossier.gaps).map(text).filter(Boolean);
    const gap = "未采集到可核实受众画像；只能使用客户 Brief 原文或标注为创作假设，不能冒充市场事实";
    if (!gaps.includes(gap)) {
      gaps.push(gap);
      dossier.gaps = gaps;
      changes.push("audience-gap-recorded");
    }
  }
  cards.insight_card = insight;

  const gaps = list(dossier.gaps).map(text).filter(Boolean);
  const stableGaps = [...new Set(gaps.map((gap) =>
    /全是好评/.test(gap)
      ? "有效评价样本 0 条；不能据此推断好评、差评或总体口碑"
      : gap))];
  if (JSON.stringify(stableGaps) !== JSON.stringify(list(dossier.gaps))) {
    dossier.gaps = stableGaps;
    changes.push("unsupported-review-consensus-gap-removed");
  }
  return { dossier, cards, changes: [...new Set(changes)] };
}
