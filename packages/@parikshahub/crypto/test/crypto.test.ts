import { describe, it, expect } from 'vitest';
import {
  GENESIS_HASH,
  buildJwks,
  computeHashChain,
  constantTimeEqual,
  findJwkByKid,
  generateEd25519KeyPair,
  hmacSha256Hex,
  jwkToPublicKeyPem,
  sha256Hex,
  signEd25519,
  verifyEd25519
} from '../src/index.js';

describe('@parikshahub/crypto', () => {
  it('signs and verifies Ed25519 payloads and round-trips through JWKS', () => {
    const kp = generateEd25519KeyPair('kid-2026-01');
    const sig = signEd25519('{"cardId":"123"}', kp.privateKeyPem);
    expect(verifyEd25519('{"cardId":"123"}', sig, kp.publicKeyPem)).toBe(true);
    expect(verifyEd25519('{"cardId":"999"}', sig, kp.publicKeyPem)).toBe(false);

    const jwks = buildJwks([{ kid: kp.kid, publicKeyPem: kp.publicKeyPem }]);
    const found = findJwkByKid(jwks, 'kid-2026-01');
    expect(found).toBeDefined();
    if (found) {
      const recoveredPem = jwkToPublicKeyPem(found);
      expect(verifyEd25519('{"cardId":"123"}', sig, recoveredPem)).toBe(true);
    }
  });

  it('computes deterministic SHA-256, HMAC, constant-time equality, and hash chains', () => {
    expect(sha256Hex('abc')).toHaveLength(64);
    expect(hmacSha256Hex('sec', 'msg')).toBe(hmacSha256Hex('sec', 'msg'));
    expect(constantTimeEqual('hello', 'hello')).toBe(true);
    expect(constantTimeEqual('hello', 'hellx')).toBe(false);
    expect(constantTimeEqual('hello', 'hell')).toBe(false);

    const h1 = computeHashChain(GENESIS_HASH, 'event-1');
    const h2 = computeHashChain(h1, 'event-2');
    expect(h1).not.toBe(GENESIS_HASH);
    expect(h2).not.toBe(h1);
    expect(computeHashChain(h1, 'event-2')).toBe(h2);
  });
});
