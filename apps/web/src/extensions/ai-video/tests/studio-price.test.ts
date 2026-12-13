import { expect, it } from "vitest";
import { formatStudioPrice } from "../studio-price";

it.each([
  [null, 3, "¥3"],
  [null, 0, "¥0"],
  [1, 7.2, "$1 ≈ ¥7.2"],
  [0, 0, "$0 ≈ ¥0"],
  [0.1234, null, "$0.1234"],
  [null, null, null],
  [NaN, Infinity, null],
  [-1, -3, null],
  [NaN, 1.5, "¥1.5"],
] as const)("renders only known, nonnegative amounts for USD %s and CNY %s", (usd, cny, expected) => {
  expect(formatStudioPrice(usd, cny)).toBe(expected);
});

it("preserves the submission receipt separator only when both prices exist", () => {
  expect(formatStudioPrice(1, 7.2, "/")).toBe("$1 / ¥7.2");
  expect(formatStudioPrice(null, 3, "/")).toBe("¥3");
});
