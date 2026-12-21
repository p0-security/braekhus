import * as jose from "jose";
import { setTimeout as sleep } from "node:timers/promises";

import { createLogger } from "../log/index.ts";
import type { PublicKeyGetter } from "../types/index.ts";

const AUTH_PATTERN = /Bearer (.*)/;
const ALG = "ES384";
const KEY_CHECK_INTERVAL_MILLIS = 60_000;
// Shared by the connect check and the tunnel check, so a token accepted at connect is not closed at once
const CLOCK_TOLERANCE_SECONDS = 120;
export const UNAUTHORIZED_CLOSE_CODE = 4001;

const logger = createLogger({ name: "auth" });
export class AuthorizationError extends Error {
  constructor() {
    super("Unauthorized");
  }
  get code() {
    return 401;
  }
  get reason() {
    return "Unauthorized";
  }
}

/** What a tunnel's connect-time auth check proved, kept to check the tunnel again later */
export type TunnelAuth = {
  clientId: string;
  /** Token expiry, in seconds since the epoch */
  exp: number;
  /** Thumbprint of the client's public key at connect */
  thumbprint: string;
};

// Errors would be logged on every attempt from the braekhus proxy to connect, only log with debug level
export const validateAuth = async (
  authorization: string | undefined,
  publicKeyGetter: PublicKeyGetter
): Promise<TunnelAuth> => {
  if (!authorization) {
    logger.debug("Authorization header not found");
    throw new AuthorizationError();
  }
  const match = authorization.match(AUTH_PATTERN);
  if (!match || !match[1]) {
    logger.debug("Bearer token not found");
    throw new AuthorizationError();
  }
  const jwt = match[1];
  // One error for every failure, so callers cannot probe which orgs and targets exist
  try {
    const clientId = jose.decodeJwt(jwt).sub;
    logger.debug({ clientId }, "Validating client ID");
    if (!clientId) throw new Error("Client ID not found");
    const key = await publicKeyGetter(clientId);
    if (!key) throw new Error("Public key not found");
    const jwk = await jose.importJWK(key as any, ALG);
    // The client signs a fresh token per connection, so a short max age limits replay
    const { payload } = await jose.jwtVerify(jwt, jwk, {
      subject: clientId,
      audience: "p0.dev",
      requiredClaims: ["exp", "iat"],
      maxTokenAge: "5m",
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    if (!payload.exp) throw new Error("Token has no expiry");
    return {
      clientId,
      exp: payload.exp,
      thumbprint: await jose.calculateJwkThumbprint(key),
    };
  } catch (error: unknown) {
    logger.debug({ error, spammy: true }, "Error during verification");
    throw new AuthorizationError();
  }
};

/** Throws `AuthorizationError` if the client's key is gone or differs from the one it connected with */
export const verifyKeyUnchanged = async (
  { clientId, thumbprint }: TunnelAuth,
  publicKeyGetter: PublicKeyGetter
) => {
  const key = await publicKeyGetter(clientId);
  if (!key) throw new AuthorizationError();
  // A malformed key counts as a changed key
  const current = await jose.calculateJwkThumbprint(key).catch(() => undefined);
  if (current !== thumbprint) throw new AuthorizationError();
};

/**
 * Closes `ws` within about a minute after its token expires, allowing for clock
 * tolerance, or after its client's key changes or is removed. A failed key
 * lookup keeps the tunnel open.
 */
export const closeOnAuthLoss = (
  ws: {
    close: (code: number, reason: string) => void;
    once: (event: "close", listener: () => void) => void;
  },
  auth: TunnelAuth,
  publicKeyGetter: PublicKeyGetter
) => {
  const controller = new AbortController();
  const { signal } = controller;
  ws.once("close", () => controller.abort());
  const watch = async () => {
    // A random first delay spreads the checks of tunnels that reconnect together after a restart
    await sleep(Math.random() * KEY_CHECK_INTERVAL_MILLIS, undefined, {
      signal,
    });
    for (;;) {
      try {
        if (Date.now() >= (auth.exp + CLOCK_TOLERANCE_SECONDS) * 1000)
          throw new AuthorizationError();
        await verifyKeyUnchanged(auth, publicKeyGetter);
      } catch (error: unknown) {
        if (error instanceof AuthorizationError) {
          logger.info(
            { clientId: auth.clientId },
            "Closing unauthorized tunnel"
          );
          return ws.close(UNAUTHORIZED_CLOSE_CODE, "Unauthorized");
        }
        logger.warn(
          { clientId: auth.clientId, error },
          "Tunnel key check failed, keeping the tunnel open"
        );
      }
      await sleep(KEY_CHECK_INTERVAL_MILLIS, undefined, { signal });
    }
  };
  // The sleep rejects when the tunnel closes, which ends the loop
  watch().catch((error: unknown) => {
    if (!signal.aborted) logger.error({ error }, "Tunnel key check stopped");
  });
};
