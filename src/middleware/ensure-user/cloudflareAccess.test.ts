import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type * as Jose from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";

const TEAM_DOMAIN = "https://team.cloudflareaccess.com";
const POLICY_AUD = "policy-aud";
const SERVICE_TOKEN = "0123456789abcdef0123456789abcdef.access";

const { jwks } = vi.hoisted(() => ({
  jwks: { resolve: undefined as Jose.JWTVerifyGetKey | undefined },
}));
vi.mock("cloudflare:workers", () => ({
  env: {
    TEAM_DOMAIN: "https://team.cloudflareaccess.com",
    POLICY_AUD: "policy-aud",
  },
}));
// Real verification against a local key set instead of the team's certs URL.
vi.mock("jose", async (importOriginal) => ({
  ...(await importOriginal<typeof Jose>()),
  createRemoteJWKSet: () => (header: never, token: never) =>
    jwks.resolve?.(header, token),
}));
vi.mock("./delegated", () => ({
  resolveSharedWorkspaceContext: vi.fn(
    async (userId: string, userEmail: string) => ({ userId, userEmail }),
  ),
}));

import { resolveCloudflareAccessContext } from "./cloudflareAccess";

let privateKey: CryptoKey;

beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  privateKey = keys.privateKey;
  jwks.resolve = createLocalJWKSet({
    keys: [{ ...(await exportJWK(keys.publicKey)), alg: "RS256" }],
  });
});

async function accessHeaders(claims: Jose.JWTPayload, audience = POLICY_AUD) {
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(TEAM_DOMAIN)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return new Headers({ "cf-access-jwt-assertion": token });
}

describe("resolveCloudflareAccessContext", () => {
  it("keeps a signed-in user's own id and email", async () => {
    await expect(
      resolveCloudflareAccessContext(
        await accessHeaders({ sub: "user-1", email: "ana@example.com" }),
      ),
    ).resolves.toEqual({ userId: "user-1", userEmail: "ana@example.com" });
  });

  // Live rows reference this exact id and email.
  it("maps a service token to its stable synthetic member", async () => {
    await expect(
      resolveCloudflareAccessContext(
        await accessHeaders({ sub: "", common_name: SERVICE_TOKEN }),
      ),
    ).resolves.toEqual({
      userId: "svc-0123456789abcdef0123456789abcdef.access",
      userEmail: "0123456789abcdef0123456789abcdef.access@service-token.local",
    });
  });

  it.each([
    ["no identity claims", {}],
    ["an empty common_name", { sub: "", common_name: "" }],
    ["a user id without an email", { sub: "user-1" }],
  ])("rejects a verified token with %s", async (_name, claims) => {
    await expect(
      resolveCloudflareAccessContext(await accessHeaders(claims)),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("rejects a service token minted for another application", async () => {
    await expect(
      resolveCloudflareAccessContext(
        await accessHeaders({ sub: "", common_name: SERVICE_TOKEN }, "other"),
      ),
    ).rejects.toMatchObject({ code: "AUTH_CONFIG_MISSING" });
  });
});
