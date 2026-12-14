/** Offline pixel and pointer regression. Run with Node and a fresh output directory.
 * No product account, live API, paid media provider or development server. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import tailwind from "@tailwindcss/vite";
import { build } from "vite";

const web = resolve(import.meta.dirname, "../../../..");
const src = join(web, "src");
const read = file => readFileSync(join(src, file), "utf8");
const out = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), "nav-check-"));
if (process.argv[2]) mkdirSync(out, { mode: 0o700 });
const temp = mkdtempSync(join(tmpdir(), "review-fixture-"));

async function bundle() {
  const video = join(temp, "sample.mp4");
  execFileSync(process.env.WL_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi",
    "-i", "smptebars=size=640x360:rate=25:d=15", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
  const fixture = read("extensions/ai-video/tests/film-review.test.tsx");
  const sample = fixture.slice(fixture.indexOf("const draft ="), fixture.indexOf("const payload ="));
  assert.ok(sample.startsWith("const draft =") && sample.includes("const verified ="));
  const studio = sample + `
    draft.trustReason="正在等待终审";
    export const ensureDemoLogin=async()=>true;
    export const trpc={ video:{ delivery:{
      list:{ query:async()=>[draft, verified] }, get:{ query:async()=>draft },
      artifact:{ query:async()=>({ contentType:"video/mp4",base64:"${readFileSync(video).toString("base64")}" }) }
    }}};
  `;
  const shell = read("App.tsx");
  const layout = shell.slice(shell.indexOf("<div data-workloom-client="), shell.indexOf("<NavigationAccessBoundary pathname="))
    .replace(/^.*<(LoomMate|StarRing).*$/gm, "");
  assert.ok(layout.includes("<SideNav") && layout.includes("wl-page-host"));
  const main = read("main.tsx").replace(/import App.*\n|import \{ BackendGate .*\n/g, "")
    .replace("<BackendGate>", "").replace("</BackendGate>", "").replace("<App />", "<Subject />");
  const entry = main + `
    import { SideNav } from "./shell/SideNav";
    import { useAskRailPadding } from "./lib/useAskRail";
    import AssetsOrStudio from "./extensions/ai-video/pages/AssetsOrStudio";
    function Subject() {
      const bare=false, railW=useAskRailPadding();
      return (${layout}<AssetsOrStudio /></div></div>);
    }`;
  const result = await build({ root:web, configFile:false, envFile:false, publicDir:false, cacheDir:join(temp, "cache"), logLevel:"error",
    plugins:[{ name:"local-delivery", enforce:"pre", load(id) {
      if (id === join(src, "main.tsx")) return entry;
      if (id === join(src, "lib/trpc.ts")) return studio;
      if (id === join(src, "shell/NavigationAccess.tsx")) return `export const useNavigationAccess = () => ({
        entries:[{ capabilityId:"ai-video.assets", title:"片库", route:"/ai-video/assets", group:"operations", icon:"play", order:1 }],
        identityKey:"fixture" })`;
      if (/extensions\/ai-video\/pages\/(Assets|Studio)\.tsx$/u.test(id)) return "export default function Other(){return null}";
    } }, tailwind()],
    build:{ write:false, outDir:join(temp, "out"), cssCodeSplit:false, rollupOptions:{ input:join(src, "main.tsx") } } });
  const files = new Map(result.output.map(o => ["/" + o.fileName, o]));
  const css = result.output.filter(o => o.fileName.endsWith(".css")).map(o => '<link href="/' + o.fileName + '" rel="stylesheet">').join("");
  const js = result.output.find(o => o.isEntry).fileName;
  const html = `<!doctype html><html lang="zh-CN" data-wl-theme="dark"><head><meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">${css}</head>
    <body><div id="root"></div><script type="module" src="/${js}"></script></body></html>`;
  return { files, html };
}

async function measure(locator) {
  return locator.evaluate(element => {
    const box = element.getBoundingClientRect();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange(), blocked = [];
    let first, total = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let i = 0; i < node.length; i++) {
        if (!node.data[i].trim()) continue;
        total++;
        range.setStart(node, i); range.setEnd(node, i+1);
        const r = range.getBoundingClientRect(), x = r.x + r.width/2, y = r.y + r.height/2;
        first ??= { x, y };
        if (!element.contains(document.elementFromPoint(x, y))) blocked.push(node.data[i]);
      }
    }
    return { text:element.innerText, rect:[box.x, box.y, box.width, box.height], total, first, blocked };
  });
}

const report = { scenarios:[], blockedRequests:[], errors:[] };
let browser;
try {
  process.chdir(web);
  const { files, html } = await bundle();
  browser = await chromium.launch({ channel:"chrome", headless:false, args:["--disable-background-networking", "--disable-sync"] });
  report.browser = browser.version();
  for (const [width,height,hidden] of [[320,568], [390,844], [820,980], [821,980], [1440,900], [1440,900,true]]) {
    const name = width + (hidden ? "-hidden" : "");
    const ctx = await browser.newContext({ viewport:{width,height}, deviceScaleFactor:1, locale:"zh-CN", offline:true, serviceWorkers:"block" });
    if (hidden) await ctx.addInitScript(() => localStorage.setItem("workloom.pc.sidenav.mode", "hidden"));
    await ctx.route("**/*", route => {
      const u = new URL(route.request().url());
      if (u.origin === "http://fixture.invalid") {
        const f = files.get(u.pathname);
        if (u.pathname === "/ai-video/assets") return route.fulfill({ contentType:"text/html", body:html });
        if (f) return route.fulfill({contentType:f.type==="chunk"?"text/javascript":"text/css", body:f.code ?? f.source});
      }
      report.blockedRequests.push(u.pathname);
      return route.abort();
    });
    const page = await ctx.newPage();
    page.on("pageerror", e => report.errors.push(e.message));
    page.setDefaultTimeout(6000);
    const capture = mode => page.screenshot({path:join(out, name+"-"+mode+".png")});
    const button = name => page.getByRole("button", {name, exact:true});
    const title = page.getByText("草稿，尚未通过终审", {exact:true});
    const review = button("逐镜验片"), select = button("待终审后选定");
    const launcher = button("展开主导航");
    const scenario = { width,height,mode:hidden ? "hidden" : width<=820 ? "mobile" : "desktop", drawer:[] };
    report.scenarios.push(scenario);
    await page.goto("http://fixture.invalid/ai-video/assets?tab=delivery&package=package-a");
    await title.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.locator("video#film").evaluate(video => video.readyState >= 1 || new Promise((ok, fail) => {
      video.addEventListener("loadedmetadata", ok, {once:true}); video.addEventListener("error", () => fail(new Error("media")), {once:true});
    }));
    await capture("initial");
    const center = target => target.evaluate(e => e.scrollIntoView({block:"center",behavior:"instant"}));
    const scroll = () => page.evaluate(() => window.scrollY + document.querySelector(".wl-page-host").scrollTop);
    await center(title);
    scenario.draft = await measure(title);
    scenario.description = await measure(title.locator("..").locator("p"));
    scenario.draftScroll = await scroll();
    await capture("draft");
    assert.ok(scenario.draft.total && scenario.description.total);
    assert.deepEqual(scenario.draft.blocked, []);
    assert.deepEqual(scenario.description.blocked, []);
    if (width<=820) {
      for (const method of ["close", "escape", "backdrop"]) {
        await launcher.click();
        const dialog = page.getByRole("dialog", {name:"主导航"});
        await dialog.waitFor();
        await page.waitForFunction(() => document.activeElement?.type === "search");
        if (method === "close") {
          await capture("drawer");
          await dialog.locator("nav").getByRole("button", {name:"关闭主导航"}).click();
        } else if (method === "escape") await page.keyboard.press("Escape");
        else await page.mouse.click(width-8, height/2);
        await dialog.waitFor({state:"detached"});
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "展开主导航");
        assert.equal(await scroll(), scenario.draftScroll);
        scenario.drawer.push(method);
      }
    }
    await center(review);
    scenario.reviewScroll = await scroll();
    scenario.review = await measure(review);
    scenario.select = await measure(select);
    scenario.selectDisabled = await select.isDisabled();
    scenario.navigation = await (width<=820 || hidden ? launcher : page.locator("nav").first()).boundingBox();
    scenario.overflow = await page.evaluate(() => {
      const host = document.querySelector(".wl-page-host");
      return Math.max(document.documentElement.scrollWidth - innerWidth, host.scrollWidth - host.clientWidth);
    });
    await capture("buttons");
    assert.equal(scenario.selectDisabled, true);
    assert.equal(scenario.overflow, 0);
    assert.ok(scenario.reviewScroll > scenario.draftScroll && scenario.navigation);
    // DOMRect rounds sticky offsets to fractional CSS pixels.
    assert.ok(scenario.navigation.y > -0.5 && scenario.navigation.y + scenario.navigation.height < height + 0.5);
    assert.deepEqual(scenario.review.blocked, []);
    assert.deepEqual(scenario.select.blocked, []);
    const {x,y} = scenario.review.first;
    await page.mouse.click(x,y);
    await button("关闭验片").waitFor();
    await button("关闭验片").click();
    await review.waitFor();
    scenario.reviewClick = "opened-and-closed";
    if (hidden) {
      await launcher.click();
      await button("隐藏主导航").click();
      await launcher.waitFor();
      scenario.restore = true;
    }
    await ctx.close();
    console.log(name, "passed");
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.blockedRequests, []);
} finally {
  await browser?.close();
  writeFileSync(join(out, "measurements.json"), JSON.stringify(report, null, 2) + "\n");
  rmSync(temp, {recursive:true});
  console.log("Results", out);
}
