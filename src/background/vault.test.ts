import { describe, expect, it } from "vitest";
import { fromBase64, toBase64 } from "@/shared/bytes";
import {
  checkNewPassword,
  decryptVault,
  deriveKeyForVault,
  deriveVaultKey,
  encryptVault,
  parseEnvelope,
  VAULT_ITERATIONS,
  type VaultSecrets,
} from "./vault";

const SECRETS: VaultSecrets = {
  mnemonic:
    "illness spike retreat truth genius clock brain pass fit cave bargain toe",
  imported: [
    { id: "a", scheme: "ed25519", seed: toBase64(new Uint8Array(32)) },
  ],
};
const FAST = 1_000;

describe("vault", () => {
  it("encrypts and decrypts with the password's key", async () => {
    const key = await deriveVaultKey("correct horse", undefined, FAST);
    const envelope = await encryptVault(SECRETS, key);

    const again = await deriveKeyForVault("correct horse", envelope);
    expect(await decryptVault(envelope, again.raw)).toEqual(SECRETS);
    expect(JSON.stringify(envelope)).not.toContain("illness");
  });

  it("uses PBKDF2 with 600,000 iterations by default", async () => {
    const key = await deriveVaultKey("correct horse");
    const envelope = await encryptVault(SECRETS, key);
    expect(envelope.kdf).toMatchObject({
      name: "PBKDF2-SHA256",
      iterations: VAULT_ITERATIONS,
    });
    expect(VAULT_ITERATIONS).toBe(600_000);
    expect(fromBase64(envelope.kdf.salt)).toHaveLength(16);
  });

  it("uses a new IV for every write", async () => {
    const key = await deriveVaultKey("correct horse", undefined, FAST);
    const first = await encryptVault(SECRETS, key);
    const second = await encryptVault(SECRETS, key);
    expect(first.cipher.iv).not.toBe(second.cipher.iv);
  });

  it("rejects a wrong password and a damaged vault the same way", async () => {
    const key = await deriveVaultKey("correct horse", undefined, FAST);
    const envelope = await encryptVault(SECRETS, key);
    const wrong = await deriveKeyForVault("wrong horse", envelope);
    await expect(decryptVault(envelope, wrong.raw)).rejects.toMatchObject({
      message: "Wrong password",
    });

    const bytes = fromBase64(envelope.ciphertext);
    bytes[0] = bytes[0]! ^ 1;
    const damaged = { ...envelope, ciphertext: toBase64(bytes) };
    await expect(decryptVault(damaged, key.raw)).rejects.toMatchObject({
      message: "Wrong password",
    });
  });

  it.each([null, {}, { version: 2 }, { version: 1, kdf: { name: "scrypt" } }])(
    "rejects the stored value %j",
    (value) => {
      expect(() => parseEnvelope(value)).toThrow(
        expect.objectContaining({ code: "internal" }),
      );
    },
  );

  it("requires a password of at least 8 characters", () => {
    expect(() => checkNewPassword("short")).toThrow(
      expect.objectContaining({ code: "invalidInput" }),
    );
    expect(() => checkNewPassword("long enough")).not.toThrow();
  });
});
