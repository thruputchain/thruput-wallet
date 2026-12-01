import { publicKeyToStrkey, secretSeedToStrkey } from "@thruputchain/client";
import { CryptographicScheme } from "@thruputchain/protocol";
import { describe, expect, it } from "vitest";
import {
  accountClaim,
  accountFromSeed,
  deriveSeed,
  generateMnemonic,
  normalizeMnemonic,
  publicIdentity,
} from "./keys";

function stellarKeys(seed: Uint8Array) {
  const { publicKey } = accountFromSeed(seed);
  if (publicKey.scheme !== CryptographicScheme.Ed25519) throw new Error();
  return [publicKeyToStrkey(publicKey.ed25519), secretSeedToStrkey(seed)];
}

// Test vectors from SEP-0005 (stellar-protocol, ecosystem/sep-0005.md).
describe("SEP-0005 derivation", () => {
  it("matches test 1 (12 words)", () => {
    const mnemonic =
      "illness spike retreat truth genius clock brain pass fit cave bargain toe";
    expect(stellarKeys(deriveSeed(mnemonic, 0))).toEqual([
      "GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6",
      "SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN",
    ]);
    expect(stellarKeys(deriveSeed(mnemonic, 9))).toEqual([
      "GBTVYYDIYWGUQUTKX6ZMLGSZGMTESJYJKJWAATGZGITA25ZB6T5REF44",
      "SCJGVMJ66WAUHQHNLMWDFGY2E72QKSI3XGSBYV6BANDFUFE7VY4XNXXR",
    ]);
  });

  it("matches test 3 (24 words)", () => {
    const mnemonic =
      "bench hurt jump file august wise shallow faculty impulse spring exact slush thunder author capable act festival slice deposit sauce coconut afford frown better";
    expect(stellarKeys(deriveSeed(mnemonic, 0))).toEqual([
      "GC3MMSXBWHL6CPOAVERSJITX7BH76YU252WGLUOM5CJX3E7UCYZBTPJQ",
      "SAEWIVK3VLNEJ3WEJRZXQGDAS5NVG2BYSYDFRSH4GKVTS5RXNVED5AX7",
    ]);
    expect(stellarKeys(deriveSeed(mnemonic, 5))).toEqual([
      "GA6RUD4DZ2NEMAQY4VZJ4C6K6VSEYEJITNSLUQKLCFHJ2JOGC5UCGCFQ",
      "SCVM6ZNVRUOP4NMCMMKLTVBEMAF2THIOMHPYSSMPCD2ZU7VDPARQQ6OY",
    ]);
  });

  it("rejects an index outside the hardened range", () => {
    const mnemonic = generateMnemonic();
    expect(() => deriveSeed(mnemonic, -1)).toThrow(RangeError);
    expect(() => deriveSeed(mnemonic, 2 ** 31)).toThrow(RangeError);
  });
});

describe("accountClaim", () => {
  it("matches the SDK account of the seed, from the public key only", () => {
    const seed = deriveSeed(generateMnemonic(), 0);
    const account = accountFromSeed(seed);
    const claim = accountClaim(publicIdentity(seed).publicKey);
    expect(claim.address).toEqual(account.address);
    expect(claim.authClaim).toEqual(account.authClaim);
  });
});

describe("recovery phrases", () => {
  it("generates 24 valid words", () => {
    const mnemonic = generateMnemonic();
    expect(mnemonic.split(" ")).toHaveLength(24);
    expect(normalizeMnemonic(mnemonic)).toBe(mnemonic);
  });

  it("normalizes spaces and case", () => {
    expect(
      normalizeMnemonic(
        "  Illness spike retreat truth genius clock\nbrain pass fit cave bargain TOE ",
      ),
    ).toBe(
      "illness spike retreat truth genius clock brain pass fit cave bargain toe",
    );
  });

  it.each([
    "illness spike retreat",
    "illness spike retreat truth genius clock brain pass fit cave bargain bargain",
    "resource asthma orphan phone ice canvas fire useful arch jewel impose vague theory cushion top",
  ])("rejects %j", (phrase) => {
    expect(() => normalizeMnemonic(phrase)).toThrow(
      expect.objectContaining({ code: "invalidInput" }),
    );
  });
});
