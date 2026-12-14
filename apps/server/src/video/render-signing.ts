import { createHash, createHmac, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { SubmissionError } from "./gen/submission-ledger.js";

/** Used by both the gate and the issuer. Never use the login or storage key. */
export function renderSigningKey(env: NodeJS.ProcessEnv) {
  const secret = env.WORKLOOM_RENDER_SIGNING_SECRET;
  const keyId = env.WORKLOOM_RENDER_SIGNING_KEY_ID?.trim() || "render-v1";
  if (!secret || Buffer.byteLength(secret.trim()) < 32 || !/^[a-zA-Z0-9._-]{1,64}$/.test(keyId)) {
    throw new SubmissionError("QUALIFICATION_SIGNING_UNAVAILABLE", "服务未配置有效的独立 render 签发密钥和标识");
  }
  return { key: Buffer.from(secret), keyId };
}

/** Independent Ed25519 purpose. RFC 8410 §10.3 PKCS#8 wrapper around a 32-byte seed. */
function receiptKey(env: NodeJS.ProcessEnv) {
  const { key, keyId } = renderSigningKey(env);
  const seed = createHmac("sha256", key).update("workloom.service-film-sources/v1\0" + keyId).digest();
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  try { return createPrivateKey({ format: "der", type: "pkcs8", key: der }); }
  finally { key.fill(0); seed.fill(0); der.fill(0); }
}

export function renderSigningReadiness(env: NodeJS.ProcessEnv = process.env) {
  try {
    const key = receiptKey(env);
    const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
    return { ready: true, publicKey } as const;
  } catch {
    return { ready: false, code: "QUALIFICATION_SIGNING_UNAVAILABLE" } as const;
  }
}

/** Signs only the fixed post-production receipt domain. No render capability is issued. */
export function signServiceSources(env: NodeJS.ProcessEnv, payload: Record<string, unknown>) {
  if (payload.schemaVersion !== "workloom.service-film-sources/v1") {
    throw new SubmissionError("SERVICE_SOURCE_INVALID", "签发用途不匹配");
  }
  return { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), receiptKey(env)).toString("base64url") };
}

/** Detached and bound to the exact v1 receipt. Adding or recovering this
 * supplemental trace never changes the source digest of an existing film. */
export function signCinematography(env: NodeJS.ProcessEnv, receipt: ReturnType<typeof signServiceSources>,
  cinematography: readonly unknown[]) {
  const serviceReceiptSha256 = createHash("sha256").update(JSON.stringify(receipt) + "\n").digest("hex");
  const message = { schemaVersion: "workloom.service-film-cinematography/v1", serviceReceiptSha256, cinematography };
  return sign(null, Buffer.from(JSON.stringify(message)), receiptKey(env)).toString("base64url");
}
