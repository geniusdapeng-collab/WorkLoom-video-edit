(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const kinds = { character: "角色", product: "商品", scene: "场景" };
  const identity = { character: ["lookId"], product: ["skuId", "packId"], scene: ["spaceId", "stateId"] };
  const fieldLabels = { lookId: "造型编号", skuId: "商品规格", packId: "包装版本", spaceId: "空间编号", stateId: "场景状态" };
  const views = { front: "正面", side: "侧面", closeup: "特写", threeQuarter: "3/4 侧", back: "背面",
    detail: "细节", wide: "全景", day: "日景", night: "夜景" };
  const defaults = { character: "front, threeQuarter, closeup, side", product: "front, back, detail", scene: "wide, detail" };
  const origins = { photo: "实拍", generated: "生成图", catalog: "商品资料图", derived: "派生图" };
  const truths = { factual: "事实参考", creative: "创意参考" };
  const phases = { gap: "待补图", review: "待审核", live: "已发布" };
  const messages = {
    BOARD_AUTH: "访问码有误，请重新输入终端中的临时访问码。",
    BOARD_FILE: "请选择不超过 25 MiB 的 PNG 或 JPEG 图片。",
    BOARD_IMAGE: "图片无法解析。请使用不超过 1200 万像素的静态 PNG 或 JPEG。",
    BOARD_STALE: "候选已发生变化，请刷新档案后重新选择。",
    BOARD_VIEWS: "请填写 1 至 64 个不同的视图编号，用逗号分隔。",
    BOARD_RESTRICTED: "此档案或图像带特殊来源、有效期或声明，请用本机命令行维护。",
    BOARD_BUSY: "工作台正在处理其他请求，请稍后再试。",
    WORKSHOP_INVALID: "请检查必填项与编号。编号支持文字、数字、下划线，内部可用点、短横线和冒号。",
    WORKSHOP_TOO_MANY_VIEWS: "包括角色必备角度在内，视图总数不能超过 64 个。",
    WORKSHOP_TOO_LARGE: "这一档案的图片总量超过 128 MiB，请减小图片后再试。",
    WORKSHOP_LOW_RESOLUTION: "分辨率不足，图片的宽和高均须达到 240 像素。",
    WORKSHOP_DUPLICATE_IMAGE: "同一图片不能用于多个视图，请选择另一张。",
    WORKSHOP_PHOTO_REQUIRED: "生成图只能用作创意参考。",
    WORKSHOP_VERSION_CONFLICT: "该编号已有其他版本，请刷新后从现有档案创建新版。",
    WORKSHOP_NOT_REPLACEABLE: "请为当前视图选择另一张图片。",
    WORKSHOP_REPLACED: "此候选已发布或被替换，请刷新后重新选择。",
    WORKSHOP_SUPPLEMENT_CONFLICT: "此候选已补图，请刷新后查看最新结果。",
    WORKSHOP_EMPTY_MEDIA: "检测到空白或颜色过于单一的图，请核对视图并换图。",
    WORKSHOP_PREVIEW_UNAVAILABLE: "视图已失效，请刷新档案。",
    WORKSHOP_SUSPENDED: "此视图已停用，请刷新档案。",
    WORKSHOP_EXPIRED: "档案已过期，请刷新后查看可用版本。",
  };
  const label = (dict, key) => Object.hasOwn(dict, key) ? dict[key] : key;
  const phase = row => row.revisionId ? "live" : row.gaps.length ? "gap" : "review";
  const id = row => row.revisionId || row.draftId;
  const normalize = value => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
  const dialog = $("editor");
  let token = "", projectId = "", rows = [], kind = "", selected, active, matches;
  let display = new AbortController();
  const previews = new Map();
  let timer;

  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }

  function button(text, action, cls) {
    const node = el("button", text, cls);
    node.type = "button";
    node.onclick = action;
    return node;
  }

  function icon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    const use = document.createElementNS(ns, "use");
    use.setAttribute("href", "#" + name);
    svg.setAttribute("aria-hidden", "true");
    svg.append(use);
    return svg;
  }

  function data(list, name, value, digest = false) {
    const dd = el("dd", value, digest ? "digest" : "");
    if (digest) {
      const box = el("details");
      box.append(el("summary", value.slice(0, 12) + "…"), el("span", value));
      dd.replaceChildren(box);
    }
    list.append(el("dt", name), dd);
  }

  function feedback(text, error = false) {
    clearTimeout(timer);
    const area = $("feedback");
    area.hidden = false;
    area.textContent = text;
    area.classList.toggle("error", error);
    if (!error) timer = setTimeout(() => { area.hidden = true; }, 3000);
  }

  function explain(error) {
    return Object.hasOwn(messages, error.message) ? messages[error.message] : "操作未完成，请检查本机服务并刷新档案核对结果。";
  }

  async function api(path, payload, signal) {
    const response = await fetch("/api/" + path, {
      method: "POST", cache: "no-store", redirect: "error", credentials: "omit",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const { code } = await response.json();
      if (response.status === 401 && !$("board").hidden) lock();
      throw new Error(code);
    }
    return path === "preview" ? response.blob() : response.json();
  }

  function release() {
    display.abort();
    for (const item of previews.values()) if (item.url) URL.revokeObjectURL(item.url);
    previews.clear();
    $("picture").removeAttribute("src");
    $("large").removeAttribute("src");
    $("picture").hidden = true;
    $("zoom").disabled = true;
  }

  function lock() {
    token = "";
    $("board").hidden = true;
    release();
    location.replace("/");
  }

  function resetFilters(nextKind = "") {
    matches = undefined;
    $("phase").value = "";
    $("filter").value = "";
    kind = nextKind;
  }

  function visible() {
    const query = normalize($("filter").value);
    const status = $("phase").value;
    const found = rows.filter(row => (!kind || kind === row.kind) && (!status || phase(row) === status)
      && (!matches || matches.has(id(row))) && (!query || [
        row.name, row.assetId, id(row), ...Object.values(row.fields), ...Object.keys(row.fields),
        ...row.views.map(item => item.view),
      ].some(value => normalize(value).includes(query))));
    if (matches) found.sort((a, b) => matches.get(id(b)).score - matches.get(id(a)).score);
    return found;
  }

  function reveal(container) {
    const chosen = container.querySelector('[aria-pressed="true"]');
    if (!chosen) return;
    const item = chosen.getBoundingClientRect(), box = container.getBoundingClientRect();
    if (item.left < box.left || item.right > box.right)
      container.scrollLeft += item.left - box.left - 3;
    if (item.top < box.top || item.bottom > box.bottom)
      container.scrollTop += item.top - box.top - 3;
  }

  window.addEventListener("resize", () => {
    reveal($("library"));
    reveal($("strip"));
  });

  // Keep the selection tied to an immutable candidate or revision, including after a refresh.
  function render(preferred, preferredView) {
    release();
    display = new AbortController();
    const found = visible();
    selected = found.find(row => id(row) === preferred) || found[0];
    $("viewer").hidden = $("details").hidden = !selected;
    $("empty").hidden = Boolean(selected);
    $("clearMatches").hidden = !matches;
    $("count").textContent = found.length;
    for (const node of $("kinds").children) node.setAttribute("aria-pressed", String(node.dataset.kind === kind));
    $("library").replaceChildren();
    if (!selected) {
      const filtered = rows.length || matches || kind || $("phase").value || $("filter").value;
      $("emptyTitle").textContent = filtered ? "未找到匹配档案" : "还没有资产档案";
      $("emptyHelp").textContent = filtered ? "可切换类型或状态，或清除筛选后重试。" : "先创建角色、商品或场景档案，再逐一补齐需要的视图。";
      $("emptyAction").textContent = filtered ? "清除筛选" : "新建档案";
      $("emptyAction").onclick = filtered ? () => { resetFilters(); render(); } : () => create();
      return;
    }
    for (const row of found) {
      const node = button("", () => render(id(row)), "record");
      node.setAttribute("aria-pressed", String(row === selected));
      const caption = el("span");
      const match = matches?.get(id(row));
      const info = match ? (match.exact ? "原图一致" : "近似度 " + Math.round(match.score * 100) + "%")
        + " · " + label(views, match.view) : kinds[row.kind] + " · " + Object.values(row.fields).join(" / ");
      caption.append(el("strong", row.name), el("small", info));
      node.title = row.name + " · " + row.assetId + " · " + info;
      node.append(icon(row.kind), caption, el("span", phases[phase(row)], "phase " + phase(row)));
      $("library").append(node);
    }
    reveal($("library"));
    details(selected, display.signal);
    frames(selected, preferredView || matches?.get(id(selected))?.view, display.signal);
  }

  function details(row, signal) {
    $("title").textContent = row.name;
    $("subtitle").textContent = [kinds[row.kind], truths[row.truth], row.projectId ? "项目档案" : "工作区共享"].join("  /  ");
    $("state").className = "phase " + phase(row);
    $("state").textContent = phases[phase(row)];
    const info = $("properties");
    info.replaceChildren();
    data(info, "档案编号", row.assetId);
    for (const [key, value] of Object.entries(row.fields)) data(info, label(fieldLabels, key), value);
    data(info, row.revisionId ? "正式版" : "候选编号", id(row), true);
    if (row.previousRevisionId) data(info, "前一版", row.previousRevisionId, true);
    if (row.expiresAt) data(info, "有效期至", new Date(row.expiresAt).toLocaleString("zh-CN"));
    for (const claim of row.claims || []) data(info, claim.field, claim.value + " · " + claim.evidence);
    const area = $("actions");
    area.replaceChildren();
    if (row.revisionId) {
      $("actionTitle").textContent = "审核与影响";
      const review = el("dl");
      data(review, "审核人", row.reviewer);
      data(review, "发布时间", new Date(row.publishedAt).toLocaleString("zh-CN"));
      data(review, "审核意见", row.note);
      const result = el("div", "正在查询镜头…");
      area.append(review, result);
      if (row.projectId === projectId && !row.claims?.length && !row.expiresAt)
        area.append(button("创建新版", () => create(row)));
      api("impacts", { revisionId: row.revisionId }, signal).then(items => {
        if (signal.aborted) return;
        result.replaceChildren(el("p", items.length ? "本项目有 " + items.length + " 条视图引用" : "本项目暂无镜头引用此版本"));
        const list = el("ul");
        for (const item of items) list.append(el("li", "第 " + item.round + " 轮 · " + item.shotId + " · " + label(views, item.view)));
        if (items.length) result.append(list);
      }).catch(error => { if (!signal.aborted) result.textContent = explain(error); });
    } else if (row.gaps.length) {
      $("actionTitle").textContent = "还缺 " + row.gaps.length + " 个视图";
      area.append(el("p", row.gaps.map(key => label(views, key)).join("、")),
        button("补充视图", () => upload(row, row.gaps[0]), "primary"));
    } else {
      $("actionTitle").textContent = "审核发版";
      const invalid = row.views.some(item => item.inspection.quality.issues.includes("EMPTY_OR_FLAT"));
      const approve = button("审核候选", () => publish(row), "primary");
      approve.disabled = invalid;
      area.append(el("p", invalid ? messages.WORKSHOP_EMPTY_MEDIA : "视图已齐备。请逐张核对画面、使用权限与来源。"), approve);
    }
  }

  function frames(row, preferredView, signal) {
    const strip = $("strip");
    strip.replaceChildren();
    const target = row.revisionId ? { revisionId: row.revisionId } : { draftId: row.draftId };
    const shown = row.views.find(item => item.view === preferredView) || row.views[0];
    function load(item) {
      const entry = previews.get(item.view);
      if (!entry.request) {
        entry.request = api("preview", { ...target, view: item.view }, signal).then(blob => {
          if (signal.aborted) return;
          entry.url = URL.createObjectURL(blob);
          const thumb = el("img");
          thumb.alt = "";
          thumb.src = entry.url;
          entry.node.firstChild.replaceWith(thumb);
          return entry.url;
        }).catch(error => {
          if (!signal.aborted) {
            entry.request = undefined;
            entry.node.title = explain(error);
            if (active === item) $("notice").textContent = explain(error);
          }
        });
      }
      return entry.request;
    }

    function show(item) {
      active = item;
      $("notice").textContent = item ? "正在读取图片…" : row.revisionId ? "此版本暂无可用视图" : "选择下方缺失视图，添加第一张图片";
      $("picture").hidden = true;
      $("zoom").disabled = true;
      $("viewTitle").textContent = item ? label(views, item.view) : "";
      $("metrics").textContent = item ? item.width + " × " + item.height + "  ·  " + origins[item.origin] : "";
      $("source").replaceChildren();
      $("quality").textContent = "";
      if (!item) {
        data($("source"), "图片", "尚无可查看的图片");
        return;
      }
      for (const [name, entry] of previews) entry.node.setAttribute("aria-pressed", String(name === item.view));
      reveal(strip);
      data($("source"), "来源", origins[item.origin]);
      data($("source"), "凭据", item.evidence);
      data($("source"), "SHA-256", item.sha256, true);
      if (item.parentSha256) data($("source"), "原图", item.parentSha256, true);
      if (item.recipe) data($("source"), "处理", item.recipe);
      if (!row.revisionId && ["photo", "generated"].includes(item.origin)) {
        const revise = el("dd");
        revise.append(button("更换当前图片", () => upload(row, item.view, item)));
        $("source").append(el("dt", "修订"), revise);
      }
      if (item.inspection.quality.issues.length) $("quality").textContent = "画面可能空白或颜色过于单一";
      load(item).then(url => {
        if (!url || signal.aborted || active !== item) return;
        const picture = $("picture");
        picture.alt = row.name + " · " + label(views, item.view);
        picture.onload = () => {
          if (signal.aborted || active !== item) return;
          picture.hidden = false;
          $("zoom").disabled = false;
          $("notice").textContent = "";
        };
        picture.onerror = () => { if (!signal.aborted && active === item) $("notice").textContent = "图片无法显示，请刷新后重试"; };
        picture.src = url;
      });
    }

    for (const item of row.views) {
      const node = button("", () => show(item), "frame");
      node.title = item.view;
      const slot = el("span", undefined, "placeholder");
      slot.append(icon("image"));
      node.append(slot, el("small", label(views, item.view)));
      strip.append(node);
      previews.set(item.view, { node });
    }
    for (const gap of row.gaps) {
      const node = button("", () => upload(row, gap), "frame missing");
      const slot = el("span", undefined, "placeholder");
      slot.append(icon("plus"));
      node.append(slot, el("small", label(views, gap)));
      node.title = "补充 " + gap;
      strip.append(node);
    }
    show(shown);
    // Fetch at most one more full-size image at a time. Long view strips load on demand.
    (async () => {
      for (const item of row.views.slice(0, 6)) {
        if (signal.aborted) break;
        if (shown !== item) await load(item);
      }
    })().catch(error => { if (!signal.aborted) feedback(explain(error), true); });
  }
  function field(name, title, options = {}) {
    const labelNode = el("label", title);
    const control = el(options.choices ? "select" : "input");
    control.name = name;
    control.required = true;
    if (options.choices) {
      for (const [value, text] of Object.entries(options.choices)) control.add(new Option(text, value));
    } else if (options.file) {
      control.type = "file";
      control.accept = "image/jpeg,image/png";
    } else {
      control.maxLength = options.max || 512;
      control.placeholder = options.placeholder || "";
    }
    if (options.value) control.value = options.value;
    labelNode.append(control);
    if (options.help) labelNode.append(el("small", options.help));
    (options.area || $("fields")).append(labelNode);
    return control;
  }

  function editor(title, hint, submit, operation) {
    $("fields").replaceChildren();
    $("dialogTitle").textContent = title;
    $("hint").textContent = hint;
    $("submit").textContent = submit;
    $("error").textContent = "";
    $("form").onsubmit = async event => {
      event.preventDefault();
      if ($("submit").disabled) return;
      const controls = [...$("form").elements].filter(item => !item.disabled);
      for (const control of controls) control.disabled = true;
      $("error").textContent = "";
      $("submit").textContent = "处理中…";
      try {
        await operation();
      } catch (error) {
        $("error").textContent = explain(error);
      } finally {
        for (const control of controls) control.disabled = false;
        $("submit").textContent = submit;
      }
    };
  }

  function showDialog() {
    dialog.showModal();
    dialog.scrollTop = 0;
  }

  function create(prior) {
    const initial = prior?.kind || kind || "character";
    editor(prior ? "创建新版" : "新建档案", prior ? "创建新的候选并重新补图。审核发布后，旧版的既有镜头引用仍会保留。"
      : "先确定具体造型、包装或场景状态。保存后再逐张补图。", "保存候选", async () => {
      const requiredViews = needed.value.split(/[,，]/u).map(s => s.trim()).map(s => s === "three-quarter" ? "threeQuarter" : s);
      if (requiredViews.includes("") || requiredViews.length > 64 || new Set(requiredViews).size !== requiredViews.length)
        throw new Error("BOARD_VIEWS");
      const fields = { ...prior?.fields };
      for (const field of group.querySelectorAll("input")) fields[field.name] = field.value.trim();
      const result = await api("draft", {
        kind: type.value, name: name.value.trim(), assetId: code.value.trim(), truth: truth.value,
        fields, requiredViews, views: [], previousRevisionId: prior?.revisionId,
      });
      await saved(result.draftId, "已保存候选，请补充所需视图。");
    });
    const type = field("kind", "档案类型", { choices: kinds, value: initial });
    const name = field("name", "档案名称", { value: prior?.name });
    const code = field("assetId", "档案编号", { value: prior?.assetId, max: 160, placeholder: "例如 studio-01" });
    if (prior) type.disabled = code.disabled = true;
    const group = el("div");
    group.id = "identity";
    $("fields").append(group);
    const truth = field("truth", "参考类型", { choices: truths, value: prior?.truth,
      help: "事实参考仅可补实拍图。生成图需选择创意参考。" });
    const needed = field("requiredViews", "所需视图", { max: 10304, help: "视图编号用逗号分隔，角色会自动包含正面、四分之三侧、特写和侧面。" });
    function change() {
      group.replaceChildren();
      for (const key of identity[type.value]) field(key, fieldLabels[key], { area: group, value: prior?.fields[key] });
      needed.value = prior ? prior.requiredViews.join(", ") : defaults[type.value];
    }
    type.onchange = change;
    change();
    showDialog();
  }

  function fileInput() {
    return field("file", "本机图片", { file: true, help: "静态 PNG 或 JPEG，单张不超过 25 MiB、1200 万像素。入档时宽高均须达到 240 像素。" });
  }

  function readFile(input) {
    const file = input.files[0];
    if (!file || !file.size || file.size > 25 * 1024 * 1024 || !["image/png", "image/jpeg"].includes(file.type))
      throw new Error("BOARD_FILE");
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reader.onabort = () => reject(new Error("BOARD_FILE"));
      reader.onload = () => resolve(reader.result.split(",")[1]);
      reader.readAsDataURL(file);
    });
  }

  function upload(row, gap, previous) {
    const title = previous ? "更换候选图片" : "补充视图";
    editor(title, row.name + " · " + truths[row.truth], "保存图片", async () => {
      const result = await api(previous ? "replace" : "supplement", { draftId: row.draftId, views: [
        { view: view.value, origin: origin.value, evidence: evidence.value.trim(), data: await readFile(file) },
      ] });
      await saved(result.draftId, previous ? "已换图并更新候选。" : "已补图并更新候选。", view.value);
    });
    const options = previous ? [gap] : row.gaps;
    const view = field("view", previous ? "当前视图" : "待补视图", { choices: Object.fromEntries(options.map(key =>
      [key, label(views, key) + (Object.hasOwn(views, key) ? " · " + key : "")])), value: gap });
    const origin = field("origin", "来源", { choices: row.truth === "factual" ? { photo: "实拍" } : { photo: "实拍", generated: "生成图" },
      value: previous?.origin });
    const file = fileInput();
    const evidence = field("evidence", "来源凭据", { placeholder: "例如 拍摄批次、授权记录或生成回执编号" });
    showDialog();
  }

  function publish(row) {
    editor("审核候选", row.name + " · " + row.views.length + " 个视图。审核通过后将在本机项目中生效。", "审核并发布", async () => {
      const result = await api("publish", { draftId: row.draftId, reviewer: reviewer.value.trim(), note: note.value.trim() });
      await saved(result.revisionId, "已发布到本机项目。");
    });
    const reviewer = field("reviewer", "审核人");
    const note = field("note", "审核意见", { placeholder: "记录核对依据和使用范围" });
    const consent = el("label", "我已核对视图、来源和本项目使用权限。", "check");
    const check = el("input");
    check.type = "checkbox";
    check.required = true;
    consent.prepend(check);
    $("fields").append(consent);
    showDialog();
  }

  function similar() {
    editor("以图查找", "在本机已发布档案中查找相似视图。近似度只供筛选，不能证明人物身份或商品版本。", "开始查找", async () => {
      const results = await api("similar", { kind: type.value, data: await readFile(file) });
      dialog.close();
      resetFilters(type.value);
      matches = new Map();
      for (const result of results) if (!matches.has(result.revisionId)) matches.set(result.revisionId, result);
      render();
    });
    const type = field("kind", "档案类型", { choices: kinds, value: kind });
    const file = fileInput();
    showDialog();
  }

  async function refresh(preferred, preferredView) {
    $("refresh").disabled = true;
    $("create").disabled = $("similar").disabled = true;
    document.querySelector("main").inert = true;
    try {
      const result = await api("list", {});
      projectId = result.projectId;
      rows = [...result.drafts, ...result.revisions];
      $("scope").textContent = result.workspaceId + " / " + projectId;
      $("scope").title = $("scope").textContent;
      $("entry").hidden = true;
      $("board").hidden = false;
      $("feedback").hidden = true;
      render(preferred, preferredView);
    } finally {
      $("refresh").disabled = false;
      $("create").disabled = $("similar").disabled = false;
      document.querySelector("main").inert = false;
    }
  }

  async function saved(preferred, text, preferredView) {
    dialog.close();
    resetFilters();
    try {
      await refresh(preferred, preferredView);
      feedback(text);
    } catch {
      feedback(text + " 刷新失败，请重新读取档案。", true);
    }
  }

  async function enter() {
    if ($("enter").disabled) return;
    token = $("key").value.trim();
    $("key").value = "";
    $("entryError").textContent = "";
    $("enter").disabled = $("key").disabled = true;
    $("enter").textContent = "正在连接…";
    try {
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error("BOARD_AUTH");
      await refresh();
    } catch (error) {
      token = "";
      $("entryError").textContent = explain(error);
    } finally {
      $("enter").disabled = $("key").disabled = false;
      $("enter").textContent = "进入工作台";
      if (!$("entry").hidden) $("key").focus();
    }
  }

  $("key").onkeydown = event => { if (event.key === "Enter") enter(); };
  $("enter").onclick = enter;
  $("lock").onclick = lock;
  $("refresh").onclick = async () => {
    matches = undefined;
    try { await refresh(selected && id(selected), active?.view); feedback("档案已刷新。"); }
    catch (error) { feedback(explain(error), true); }
  };
  $("create").onclick = () => create();
  $("similar").onclick = similar;
  $("clearMatches").onclick = () => { resetFilters(); render(); };
  $("filter").oninput = $("phase").onchange = () => render();
  for (const node of $("kinds").children) node.onclick = () => {
    matches = undefined;
    kind = node.dataset.kind;
    render();
  };
  $("cancel").onclick = () => dialog.close();
  dialog.oncancel = event => { if ($("submit").disabled) event.preventDefault(); };
  dialog.onclose = () => { $("form").onsubmit = null; $("fields").replaceChildren(); };
  $("zoom").onclick = () => {
    $("large").src = $("picture").src;
    $("large").alt = $("picture").alt;
    $("lightbox").showModal();
  };
  $("close").onclick = () => $("lightbox").close();
  window.addEventListener("pagehide", () => {
    token = "";
    $("board").hidden = true;
    release();
  });
  window.addEventListener("pageshow", event => { if (event.persisted) lock(); });
})();
