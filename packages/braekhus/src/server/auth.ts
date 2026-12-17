import * as jose from "jose";

import { createLogger } from "../log/index.ts";
import type { PublicKeyGetter } from "../types/index.ts";

const AUTH_PATTERN = /Bearer (.*)/;
const ALG = "ES384";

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

// Errors would be logged on every attempt from the braekhus proxy to connect, only log with debug level
export const validateAuth = async (
  authorization: string | undefined,
  publicKeyGetter: PublicKeyGetter
): Promise<string> => {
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
    await jose.jwtVerify(jwt, jwk, {
      subject: clientId,
      audience: "p0.dev",
      requiredClaims: ["exp", "iat"],
      maxTokenAge: "5m",
      clockTolerance: "2m",
    });
    return clientId;
  } catch (error: unknown) {
    logger.debug({ error, spammy: true }, "Error during verification");
    throw new AuthorizationError();
  }
};
