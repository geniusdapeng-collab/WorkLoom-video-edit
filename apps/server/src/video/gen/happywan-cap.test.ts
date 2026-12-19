import { describe, expect, it } from "vitest";
import { HAPPYWAN_PROJECT_CAP_FEN, happyWanProjectCapFen } from "./submission-ledger.js";

describe("HappyWan project cap", () => {
  it("defaults to the reserved 20-yuan video sub-cap", () => {
    expect(HAPPYWAN_PROJECT_CAP_FEN).toBe(2000);
    expect(happyWanProjectCapFen(undefined)).toBe(2000);
  });

  it("accepts stricter amounts through 20 yuan and rejects malformed or larger values", () => {
    for (const [input, fen] of [["0.01", 1], ["9", 900], ["19.99", 1999], ["20", 2000], ["20.00", 2000]] as const) {
      expect(happyWanProjectCapFen(input)).toBe(fen);
    }
    for (const input of ["", "0", "-1", "1e1", " 9", "09", "20.01", "21", "0.009", "NaN"]) {
      expect(() => happyWanProjectCapFen(input)).toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    }
  });
});
