import { describe, expect, it } from "vitest";
import { confirmsPhrase, pickConfirmPositions } from "./confirm";

describe("phrase confirmation", () => {
  it("picks distinct positions in order", () => {
    const values = [0.9, 0.1, 0.1, 0.5];
    const positions = pickConfirmPositions(24, 3, () => values.shift()!);
    expect(positions).toEqual([2, 12, 21]);
  });

  it("accepts the right words, ignoring case and spaces", () => {
    const words = ["alpha", "bravo", "charlie", "delta"];
    expect(confirmsPhrase(words, [1, 3], [" Bravo", "delta "])).toBe(true);
    expect(confirmsPhrase(words, [1, 3], ["bravo", "charlie"])).toBe(false);
    expect(confirmsPhrase(words, [1, 3], ["bravo"])).toBe(false);
  });
});
