// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  measureCuts, mountFilmReview, type FilmReviewInput,
} from "../../../../../../packages/video-studio/src/film-review/player.mjs";

afterEach(() => vi.restoreAllMocks());

/** Exercise the text on the actual transition card, including its sign. No
 * network request or browser decoder is needed for these precomputed bins. */
function card(options: { delta?: number; left?: number; right?: number; before?: number; after?: number;
  silentIntro?: true; hasAudio?: boolean; missing?: true }) {
  const { delta = 0, left = 0.5, right = 0.5 * 10 ** (delta / 10), before = 100, after = 100 } = options;
  const energy = [...Array(before).fill(left), ...Array(after).fill(right)];
  const duration = energy.length / 100;
  const cuts = [{ start: 0, end: before / 100, silentIntro: options.silentIntro }, { start: before / 100, end: duration }];
  const input: FilmReviewInput = { src: "https://fixture.invalid/demo.mp4", title: "电平测试", cuts, duration,
    hasAudio: options.hasAudio, energy: options.missing ? undefined : energy };
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockReturnValue(undefined);
  const host = document.createElement("div");
  const release = mountFilmReview(host, input);
  try {
    const root = host.shadowRoot!;
    const media = root.querySelector("video")!;
    Object.defineProperty(media, "duration", { value: duration });
    media.dispatchEvent(new Event("loadedmetadata"));
    expect(root.querySelectorAll("#cuts button")).toHaveLength(1);
    return { text: root.querySelector("#cuts button .mono")?.textContent ?? null, value: measureCuts(energy, cuts)[0] };
  } finally { release(); }
}

it.each([
  [-0.051, "-0.1 dB"], [-0.049, "0.0 dB"], [-0.001, "0.0 dB"], [0, "0.0 dB"],
  [0.001, "0.0 dB"], [0.049, "0.0 dB"], [0.051, "+0.1 dB"],
] as const)("rounds %s dB before deciding its displayed sign", (delta, expected) => {
  const { text, value } = card({ delta });
  expect(value).toBeCloseTo(delta, 6);
  expect(text).toBe(expected);
});

it.each([
  { left: 0 }, { right: 0 }, { left: 0, right: 0 }, { silentIntro: true, left: 0.000001 },
  { before: 24 }, { after: 24 }, { hasAudio: false }, { missing: true },
] as const)("omits an unavailable measurement for %j", options => {
  expect(card(options).text).toBeNull();
});

it("measures exactly one complete 250 ms window on either side", () => {
  expect(card({ before: 25, after: 25 })).toEqual({ text: "0.0 dB", value: 0 });
});
