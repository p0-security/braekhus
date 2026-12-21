import * as jose from "jose";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AuthorizationError,
  UNAUTHORIZED_CLOSE_CODE,
  closeOnAuthLoss,
  validateAuth,
} from "../auth.ts";

// Fake timers do not reach node:timers/promises, so route its sleep through the global setTimeout
vi.mock("node:timers/promises", () => ({
  setTimeout: (millis: number) =>
    new Promise((resolve) => setTimeout(resolve, millis)),
}));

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
    ).resolves.toMatchObject({ clientId: "test-client" });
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
    ).resolves.toMatchObject({ clientId: "test-client" });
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

describe("closeOnAuthLoss", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const UNAUTHORIZED = [[UNAUTHORIZED_CLOSE_CODE, "Unauthorized"]];

  type CurrentKey = (key: jose.JWK, rotatedKey: jose.JWK) => Promise<unknown>;

  it.each<[string, number, CurrentKey, unknown[]]>([
    ["keeps a tunnel whose key is unchanged", 3600, async (key) => key, []],
    [
      "keeps a tunnel within the clock tolerance of its expiry",
      30,
      async (key) => key,
      [],
    ],
    [
      "closes a tunnel whose token expired",
      -90,
      async (key) => key,
      UNAUTHORIZED,
    ],
    [
      "closes a tunnel whose key was rotated",
      3600,
      async (_, rotatedKey) => rotatedKey,
      UNAUTHORIZED,
    ],
    [
      "closes a tunnel whose key was removed",
      3600,
      async () => undefined,
      UNAUTHORIZED,
    ],
    [
      "keeps a tunnel when the key lookup fails",
      3600,
      async () => {
        throw new Error("Firestore unavailable");
      },
      [],
    ],
  ])("%s", async (_, expiresInSeconds, currentKey, expectedCloses) => {
    const { publicKey } = await jose.generateKeyPair("ES384");
    const key = await jose.exportJWK(publicKey);
    const rotatedKey = await jose.exportJWK(
      (await jose.generateKeyPair("ES384")).publicKey
    );
    const ws = Object.assign(new EventEmitter(), { close: vi.fn() });

    closeOnAuthLoss(
      ws,
      {
        clientId: "test-client",
        exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
        thumbprint: await jose.calculateJwkThumbprint(key),
      },
      () => currentKey(key, rotatedKey)
    );
    // The first check runs within one interval, the second one interval later
    await vi.advanceTimersByTimeAsync(120_000);

    expect(ws.close.mock.calls).toEqual(expectedCloses);
  });
});
