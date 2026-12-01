import { fromBase64, toBase64 } from "@/shared/bytes";
import { WalletError } from "@/shared/errors";
import { MIN_PASSWORD_LENGTH } from "@/shared/password";

/** PBKDF2-SHA256 iterations (OWASP 2023). Tests pass fewer. */
export const VAULT_ITERATIONS = 600_000;
const MAX_PASSWORD_LENGTH = 1024;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const ASSOCIATED_DATA = new TextEncoder().encode("thruput-wallet:vault:1");

/** The encrypted vault, as stored in `storage.local`. */
export interface VaultEnvelope {
  version: 1;
  kdf: { name: "PBKDF2-SHA256"; iterations: number; salt: string };
  cipher: { name: "AES-256-GCM"; iv: string };
  ciphertext: string;
}

/** An imported key. Derived keys are not stored; the phrase holds them. */
export interface ImportedSecret {
  id: string;
  scheme: "ed25519";
  /** The 32-byte Ed25519 seed, base64. */
  seed: string;
}

/** The decrypted vault: the secrets, and nothing else. */
export interface VaultSecrets {
  mnemonic: string;
  imported: ImportedSecret[];
}

/** A vault key with the salt it was derived with. */
export interface VaultKey {
  /** The raw AES-256 key. The session keeps it while the wallet is unlocked. */
  raw: Uint8Array;
  salt: Uint8Array;
  iterations: number;
}

export function checkNewPassword(password: string) {
  if (password.length < MIN_PASSWORD_LENGTH)
    throw new WalletError(
      "invalidInput",
      `Use a password of at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  if (password.length > MAX_PASSWORD_LENGTH)
    throw new WalletError("invalidInput", "The password is too long");
}

/** Derive a vault key from a password. Omit `salt` to make a new one. */
export async function deriveVaultKey(
  password: string,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(SALT_BYTES)),
  iterations = VAULT_ITERATIONS,
): Promise<VaultKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: toBuffer(salt), iterations },
    material,
    KEY_BYTES * 8,
  );
  return { raw: new Uint8Array(bits), salt, iterations };
}

/** Derive the key for an existing vault, using the vault's salt. */
export function deriveKeyForVault(
  password: string,
  envelope: VaultEnvelope,
): Promise<VaultKey> {
  return deriveVaultKey(
    password,
    fromBase64(envelope.kdf.salt),
    envelope.kdf.iterations,
  );
}

/** Encrypt secrets with a new IV. */
export async function encryptVault(
  secrets: VaultSecrets,
  key: VaultKey,
): Promise<VaultEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify(secrets));
  try {
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: ASSOCIATED_DATA },
      await aesKey(key.raw),
      plaintext,
    );
    return {
      version: 1,
      kdf: {
        name: "PBKDF2-SHA256",
        iterations: key.iterations,
        salt: toBase64(key.salt),
      },
      cipher: { name: "AES-256-GCM", iv: toBase64(iv) },
      ciphertext: toBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    plaintext.fill(0);
  }
}

/** Decrypt a vault. A wrong key and a damaged vault give the same error. */
export async function decryptVault(
  envelope: VaultEnvelope,
  raw: Uint8Array,
): Promise<VaultSecrets> {
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toBuffer(fromBase64(envelope.cipher.iv)),
          additionalData: ASSOCIATED_DATA,
        },
        await aesKey(raw),
        toBuffer(fromBase64(envelope.ciphertext)),
      ),
    );
  } catch {
    throw new WalletError("wrongPassword", "Wrong password");
  }
  try {
    return parseSecrets(JSON.parse(new TextDecoder().decode(plaintext)));
  } finally {
    plaintext.fill(0);
  }
}

/** Check a stored value before the wallet trusts it as a vault. */
export function parseEnvelope(value: unknown): VaultEnvelope {
  const envelope = value as Partial<VaultEnvelope> | null;
  if (
    envelope?.version !== 1 ||
    envelope.kdf?.name !== "PBKDF2-SHA256" ||
    !Number.isSafeInteger(envelope.kdf.iterations) ||
    envelope.kdf.iterations < 1 ||
    typeof envelope.kdf.salt !== "string" ||
    envelope.cipher?.name !== "AES-256-GCM" ||
    typeof envelope.cipher.iv !== "string" ||
    typeof envelope.ciphertext !== "string"
  )
    throw new WalletError(
      "internal",
      "The stored vault is damaged or has an unsupported format",
    );
  return envelope as VaultEnvelope;
}

function parseSecrets(value: unknown): VaultSecrets {
  const secrets = value as Partial<VaultSecrets> | null;
  if (
    typeof secrets?.mnemonic !== "string" ||
    !Array.isArray(secrets.imported) ||
    !secrets.imported.every(
      (entry: Partial<ImportedSecret>) =>
        typeof entry?.id === "string" &&
        entry.scheme === "ed25519" &&
        typeof entry.seed === "string",
    )
  )
    throw new WalletError("internal", "The vault contents are damaged");
  return { mnemonic: secrets.mnemonic, imported: secrets.imported };
}

function aesKey(raw: Uint8Array) {
  return crypto.subtle.importKey("raw", toBuffer(raw), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** WebCrypto wants an ArrayBuffer-backed view. */
function toBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}
