import * as jose from "jose";
import { describe, expect, it } from "vitest";

import { AuthorizationError, validateAuth } from "../auth.ts";

const NOW = Math.floor(Date.now() / 1000);

type Claims = { iat?: number; exp?: number };

const VALID_CLAIMS: Claims = { iat: NOW, exp: NOW + 3600 };

const signToken = async (
  privateKey: jose.KeyLike,
  alg: string,
  clientId: string,
  claims: Claims = VALID_CLAIMS
) =>
  new jose.SignJWT(claims)
    .setProtectedHeader({ alg })
    .setAudience("p0.dev")
    .setSubject(clientId)
    .sign(privateKey);

describe("validateAuth", () => {
  it("accepts a valid ES384 token verified against the matching EC public key", async () => {
    const { publicKey, privateKey } = await jose.generateKeyPair("ES384");
    const publicJwk = await jose.exportJWK(publicKey);
    const token = await signToken(privateKey, "ES384", "test-client");

    await expect(
      validateAuth(`Bearer ${token}`, async () => publicJwk)
    ).resolves.toBe("test-client");
  });

  it("accepts a token from a client whose clock is a minute fast", async () => {
    const { publicKey, privateKey } = await jose.generateKeyPair("ES384");
    const publicJwk = await jose.exportJWK(publicKey);
    const token = await signToken(privateKey, "ES384", "test-client", {
      iat: NOW + 60,
      exp: NOW + 3660,
    });

    await expect(
      validateAuth(`Bearer ${token}`, async () => publicJwk)
    ).resolves.toBe("test-client");
  });

  it.each<[string, Claims]>([
    ["has no exp", { iat: NOW }],
    ["has no iat", { exp: NOW + 3600 }],
    ["is older than the max token age", { iat: NOW - 600, exp: NOW + 3600 }],
    ["is expired", { iat: NOW - 360, exp: NOW - 300 }],
  ])("rejects a token that %s", async (_, claims) => {
    const { publicKey, privateKey } = await jose.generateKeyPair("ES384");
    const publicJwk = await jose.exportJWK(publicKey);
    const token = await signToken(privateKey, "ES384", "test-client", claims);

    await expect(
      validateAuth(`Bearer ${token}`, async () => publicJwk)
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("rejects a token signed by a different key than the one returned by publicKeyGetter", async () => {
    const { privateKey } = await jose.generateKeyPair("ES384");
    const { publicKey: otherPublicKey } = await jose.generateKeyPair("ES384");
    const otherPublicJwk = await jose.exportJWK(otherPublicKey);
    const token = await signToken(privateKey, "ES384", "test-client");

    await expect(
      validateAuth(`Bearer ${token}`, async () => otherPublicJwk)
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("rejects when no public key is found for the client", async () => {
    const { privateKey } = await jose.generateKeyPair("ES384");
    const token = await signToken(privateKey, "ES384", "test-client");

    await expect(
      validateAuth(`Bearer ${token}`, async () => undefined)
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("rejects a malformed token", async () => {
    await expect(
      validateAuth("Bearer not-a-jwt", async () => ({ kty: "EC" }))
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("rejects when publicKeyGetter throws", async () => {
    const { privateKey } = await jose.generateKeyPair("ES384");
    const token = await signToken(privateKey, "ES384", "unknown-org:host:ssh");

    await expect(
      validateAuth(`Bearer ${token}`, async () => {
        throw new Error("Org not found");
      })
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("rejects when the Authorization header is missing", async () => {
    await expect(
      validateAuth(undefined, async () => ({ kty: "EC" }))
    ).rejects.toBeInstanceOf(AuthorizationError);
  });
});
