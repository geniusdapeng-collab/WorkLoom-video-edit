// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FilmReviewInput } from "../../../../../../packages/video-studio/src/film-review/player.mjs";

const fake = vi.hoisted(() => ({
  mount: vi.fn(), release: vi.fn(), list: vi.fn(), media: vi.fn(),
  packages: vi.fn(), detail: vi.fn(), artifact: vi.fn(), select: vi.fn(),
}));
vi.mock("../../../../../../packages/video-studio/src/film-review/player.mjs", () => ({ mountFilmReview: fake.mount }));
vi.mock("../../../lib/trpc", () => ({
  ensureDemoLogin: async () => undefined,
  trpc: { video: {
    media: {
      films: { query: fake.list }, list: { query: fake.list }, get: { query: fake.media },
      tagGroups: { query: async () => ({ groups: [] }) }, quota: { query: async () => null },
      collections: { list: { query: async () => ({ items: [] }) } },
    },
    delivery: {
      list: { query: fake.packages }, get: { query: fake.detail },
      artifact: { query: fake.artifact }, selectVariant: { mutate: fake.select },
    },
  } },
}));
vi.mock("../../../components/hud", () => ({
  BannerAlert: ({ children }: { children: ReactNode }) => <p role="alert">{children}</p>,
  EmptyState: () => null, Skeleton: () => null,
}));

import { FilmReview } from "../components/FilmReview";
import MediaFilms from "../pages/MediaFilms";
import MediaLibrary from "../pages/MediaLibrary";
import Delivery from "../pages/Delivery";

const film = {
  id: "p1", kind: "final_cut", title: "橘色黎明", durationSeconds: 12.4, url: "/media/final.mp4?sig=fixture",
  projectTitle: "天际线", version: 4, provenance: { role: "master", revision: 2 }, tags: [], versions: [],
  createdAt: "2026-01-01T06:00:00Z", hasLocalFile: true, publishTasks: { total: 1, published: 1, failed: 0 },
};
const second = { ...film, id: "p2", title: "蓝色黄昏", url: "/media/other.mp4", provenance: {}, sourceType: "recut" };
const draft = {
  dir: "package-a", title: "春日", fps: 25, trustStatus: "draft", revision: 3, variantCount: 1, revisionCount: 0,
  latestRevisionWarnings: [], subtitleFiles: [], enhancements: [], divergence: [], checks: [], revisions: [],
  master: { ref: "main.mp4", duration: 15 },
  variants: [{ id: "B", name: "柔光", videoRef: "other.mp4", duration: 13.5, copy: { hashtags: [] } }],
};
const verified = { ...draft, dir: "package-b", title: "落叶", trustStatus: "verified" };
const payload = (base64: string) => ({ contentType: "video/mp4", base64 });
let root: Root;
let host: HTMLDivElement;
const render = (node: ReactNode) => act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
const button = (title: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(title))!;
const click = (title: string) => act(async () => button(title).click());
const escape = () => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
const card = (title: string) => [...document.querySelectorAll<HTMLElement>("[tabindex='0']")].find((b) => b.textContent?.includes(title))!;
const current = () => fake.mount.mock.lastCall![1] as FilmReviewInput;
const review = () => document.querySelector('[data-testid="film-review"]');
function pending() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { resolve, promise };
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fake.mount.mockImplementation((node: HTMLElement) => {
    node.attachShadow({ mode: "open" });
    return fake.release;
  });
  fake.list.mockResolvedValue({ items: [film, second], nextCursor: null });
  fake.media.mockImplementation(async ({ id }) => id === "p1" ? film : second);
  fake.packages.mockResolvedValue([draft, verified]);
  fake.detail.mockImplementation(async ({ dir }) => dir === draft.dir ? draft : verified);
  fake.artifact.mockImplementation(async ({ ref }) => payload(ref === "main.mp4" ? "YQ==" : "Yg=="));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("keeps one live shadow host through StrictMode, rerenders, exit and reopening", async () => {
  const player = <StrictMode><FilmReview title="/media/file?ticket=secret" src="blob:fixture" duration={-1} /></StrictMode>;
  await render(player);
  expect(review()?.childElementCount).toBe(1);
  expect(current()).toMatchObject({ title: "未命名成片", src: "blob:fixture", duration: undefined });
  const mounts = fake.mount.mock.calls.length;
  await click("全屏验片");
  await escape();
  expect(button("全屏验片")).toBeDefined();
  expect(fake.mount).toHaveBeenCalledTimes(mounts);
  await render(null);
  expect(fake.release).toHaveBeenCalledTimes(mounts);
  expect(review()).toBeNull();
});

it("recovers from mount errors without displaying the source or raw exception", async () => {
  fake.mount.mockImplementationOnce(() => { throw new Error("ticket=secret"); });
  await render(<FilmReview title="测试" src="bad" />);
  expect(host.textContent).not.toContain("secret");
  await click("重试");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(review()?.childElementCount).toBe(1);
});

it("uses fresh history detail, never derives cuts from raw shots and returns to the provenance panel", async () => {
  fake.media.mockResolvedValueOnce({ ...film, url: "/media/latest.mp4?sig=renewed", prompt: "镜头向前" });
  await render(<MediaFilms />);
  await click(film.title);
  expect(current()).toMatchObject({ title: film.title, src: "/media/latest.mp4?sig=renewed", edition: "母版 · v2", duration: 12.4 });
  expect(current().cuts).toBeUndefined();
  expect(document.body.textContent).not.toContain("sig=");
  await escape();
  expect(review()).toBeNull();
  expect(fake.release).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("镜头向前");
  await click("逐镜验片");
  expect(review()).not.toBeNull();
  await click("关闭验片");
  expect(review()).toBeNull();
});

it.each(["missing", "denied", "mismatch"])("does not play a stale list URL on %s media", async (reason) => {
  if (reason === "denied") fake.media.mockRejectedValueOnce(new Error("无权访问"));
  else fake.media.mockResolvedValueOnce(reason === "missing" ? { ...film, url: null } : second);
  await render(<MediaFilms />);
  await click(film.title);
  expect(fake.mount).not.toHaveBeenCalled();
  expect(button("重新读取成片")).toBeDefined();
});

it.each(["films", "library"])("ignores late responses when switching %s", async (page) => {
  const late = pending();
  fake.media.mockReturnValueOnce(late.promise);
  await render(page === "films" ? <MediaFilms /> : <MediaLibrary />);
  const choose = async (title: string) => act(async () => (page === "films" ? button(title) : card(title)).click());
  await choose(film.title);
  await choose(second.title);
  await act(async () => late.resolve(film));
  expect(fake.mount).toHaveBeenCalledTimes(1);
  expect(current()).toMatchObject({ title: second.title, src: second.url, sourceLabel: "重剪成片", edition: "素材 v4" });
  await escape();
  if (page === "library") {
    expect(button("保存标签")).toBeDefined();
    expect(host.querySelector("a[download]")?.getAttribute("href")).toBe(second.url);
  }
});

it.each([["clip", "video"], ["upload_video", "video"], ["cover", "img"], ["upload_audio", "audio"]])(
  "keeps native preview for %s", async (kind, tag) => {
    fake.media.mockResolvedValueOnce({ ...film, kind });
    await render(<MediaLibrary />);
    await act(async () => card(film.title).click());
    expect(host.querySelector(tag!)?.getAttribute("src")).toBe(film.url);
    expect(fake.mount).not.toHaveBeenCalled();
  },
);

it("previews master and variant separately without authorizing the draft", async () => {
  await render(<Delivery />);
  expect(current()).toMatchObject({ title: draft.title, src: "data:video/mp4;base64,YQ==", duration: 15, fps: 25, edition: "母版 · v3", sourceLabel: "草稿待终审" });
  expect(button("待终审后选定").disabled).toBe(true);
  await click("逐镜验片");
  expect(current()).toMatchObject({ title: draft.title, src: "data:video/mp4;base64,Yg==", duration: 13.5, edition: "柔光 · v3" });
  expect(fake.release).toHaveBeenCalledTimes(1);
  await escape();
  expect(current().duration).toBe(15);
  expect(host.querySelectorAll("a[download]")).toHaveLength(2);
  expect(fake.select).not.toHaveBeenCalled();
  await click(verified.title);
  expect(current().sourceLabel).toBe("终审通过");
  expect(fake.select).not.toHaveBeenCalled();
  await click("选这个版本");
  expect(fake.select).toHaveBeenCalledExactlyOnceWith({ dir: verified.dir, variantId: "B" });
});

it("isolates identical file refs when a previous package resolves late", async () => {
  const late = pending();
  fake.artifact.mockReturnValueOnce(late.promise);
  await render(<Delivery />);
  expect(host.textContent).toContain("正在读取母版");
  expect(host.textContent).not.toContain("母版文件缺失");
  await click(verified.title);
  await act(async () => late.resolve(payload("ZQ==")));
  expect(fake.mount).toHaveBeenCalledTimes(1);
  expect(current()).toMatchObject({ title: verified.title, src: "data:video/mp4;base64,YQ==" });
  expect(fake.artifact).toHaveBeenCalledTimes(3);
});

it("retains the delivery size limit and still permits review of an available variant", async () => {
  fake.artifact.mockRejectedValueOnce(new Error("超过页内上限"));
  await render(<Delivery />);
  expect(host.textContent).toContain("超过页内上限");
  expect(fake.mount).not.toHaveBeenCalled();
  expect(host.querySelectorAll("a[download]")).toHaveLength(1);
  await click("逐镜验片");
  expect(current().duration).toBe(13.5);
  expect(fake.select).not.toHaveBeenCalled();
});
