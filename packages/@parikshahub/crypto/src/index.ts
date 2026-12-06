import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify
} from 'node:crypto';

export interface Ed25519KeyPair {
  kid: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface Ed25519Jwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid: string;
  use: 'sig';
  alg: 'EdDSA';
}

export interface Jwks {
  keys: Ed25519Jwk[];
}

export function generateEd25519KeyPair(kid: string): Ed25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  return { kid, publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function signEd25519(payload: string | Buffer, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  const sig = cryptoSign(null, typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload, key);
  return sig.toString('base64url');
}

export function verifyEd25519(
  payload: string | Buffer,
  signatureBase64Url: string,
  publicKeyPem: string
): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    const sig = Buffer.from(signatureBase64Url, 'base64url');
    return cryptoVerify(
      null,
      typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload,
      key,
      sig
    );
  } catch {
    return false;
  }
}

export function publicKeyPemToJwk(kid: string, publicKeyPem: string): Ed25519Jwk {
  const keyObj = createPublicKey(publicKeyPem);
  const exported = keyObj.export({ format: 'jwk' }) as { kty?: string; crv?: string; x?: string };
  if (exported.kty !== 'OKP' || exported.crv !== 'Ed25519' || !exported.x) {
    throw new Error('Expected an Ed25519 public key');
  }
  return {
    kty: 'OKP',
    crv: 'Ed25519',
    x: exported.x,
    kid,
    use: 'sig',
    alg: 'EdDSA'
  };
}

export function jwkToPublicKeyPem(jwk: Ed25519Jwk): string {
  const keyObj = createPublicKey({
    key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
    format: 'jwk'
  });
  return keyObj.export({ type: 'spki', format: 'pem' }).toString();
}

export function buildJwks(items: ReadonlyArray<{ kid: string; publicKeyPem: string }>): Jwks {
  return {
    keys: items.map((item) => publicKeyPemToJwk(item.kid, item.publicKeyPem))
  };
}

export function findJwkByKid(jwks: Jwks, kid: string): Ed25519Jwk | undefined {
  return jwks.keys.find((k) => k.kid === kid);
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hmacSha256Hex(secret: string | Buffer, input: string | Buffer): string {
  return createHmac('sha256', secret).update(input).digest('hex');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Perform dummy comparison against bufA to maintain constant-time behavior for same-length mismatch,
    // though length mismatch immediately yields false safely without leaking byte-prefix match.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export const GENESIS_HASH = '0'.repeat(64);

export function computeHashChain(prevHash: string, canonicalPayload: string | Buffer): string {
  const payloadHash = sha256Hex(canonicalPayload);
  return sha256Hex(`${prevHash}:${payloadHash}`);
}

export function deriveAesKey(secret: string | Buffer): Buffer {
  if (Buffer.isBuffer(secret) && secret.length === 32) return secret;
  return createHash('sha256').update(secret).digest();
}

export function encryptAes256Gcm(plaintext: string, keySecret: string | Buffer): string {
  const key = deriveAesKey(keySecret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptAes256Gcm(encoded: string, keySecret: string | Buffer): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported ciphertext format');
  }
  const [, ivHex, tagHex, ctHex] = parts;
  if (!ivHex || !tagHex || !ctHex) {
    throw new Error('Malformed ciphertext envelope');
  }
  const key = deriveAesKey(keySecret);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(ctHex, 'hex')),
    decipher.final()
  ]);
  return plain.toString('utf8');
}
