import {
  verifySignatureChallenge,
  issueAuthSessionToken,
  verifyAuthSessionToken,
} from "./challenge.ts";
import type { AuditActorProofType, AuditSource } from "./types.ts";

export interface NotificationAuthResult {
  valid: boolean;
  reason?: string;
  actorProofType: AuditActorProofType;
  authToken?: string;
}

/**
 * Resolves whether a request originated from the Settings UI or a direct API caller.
 */
export function resolveAuditSource(req: Request, bodySource?: unknown): AuditSource {
  if (bodySource === "UI" || bodySource === "API") {
    return bodySource;
  }
  if (req.headers.get("x-streampay-source") === "UI") {
    return "UI";
  }
  return "API";
}

function extractChallengeFromHeaders(req: Request): string | undefined {
  const b64 = req.headers.get("x-challenge-b64");
  if (b64) {
    try {
      return Buffer.from(b64, "base64").toString("utf8");
    } catch {
      return undefined;
    }
  }
  return req.headers.get("x-challenge-text") ?? undefined;
}

/**
 * Authenticates a notification request for `expectedAddress` using either:
 * 1. An HMAC-signed Bearer session token (issued after challenge verification), or
 * 2. A fresh ed25519 signature challenge (`challengeText` + `signature`).
 */
export function authenticateNotificationRequest(
  req: Request,
  expectedAddress: string,
  body?: { challengeText?: string; signature?: string }
): NotificationAuthResult {
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : req.headers.get("x-notification-token")?.trim();

  if (bearerToken) {
    const tokenResult = verifyAuthSessionToken(bearerToken, expectedAddress);
    if (!tokenResult.valid) {
      return {
        valid: false,
        reason: tokenResult.reason,
        actorProofType: "none",
      };
    }
    return {
      valid: true,
      actorProofType: "signature_challenge",
      authToken: bearerToken,
    };
  }

  const challengeText = body?.challengeText ?? extractChallengeFromHeaders(req);
  const signature = body?.signature ?? req.headers.get("x-signature") ?? undefined;

  if (!challengeText || !signature) {
    return {
      valid: false,
      reason: "Missing authentication credentials (signature challenge or session token).",
      actorProofType: "none",
    };
  }

  const verification = verifySignatureChallenge(challengeText, signature, expectedAddress);
  if (!verification.valid) {
    return {
      valid: false,
      reason: verification.reason,
      actorProofType: "none",
    };
  }

  return {
    valid: true,
    actorProofType: "signature_challenge",
    authToken: issueAuthSessionToken(expectedAddress),
  };
}
