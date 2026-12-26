import { createHmac } from "node:crypto";
import type * as ShopifyServer from "./shopify.server";
import type { boundary as sdkBoundary } from "@shopify/shopify-app-remix/server";
import { Session } from "@shopify/shopify-api";
import { UNSAFE_ErrorResponseImpl } from "@remix-run/router";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The real application SDK and Prisma adapter use a synthetic table and
// synthetic OAuth server. No network request or live database is permitted.
const { rows, upsert, findUnique } = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    rows,
    upsert: vi.fn(async ({ where, create, update }: {
      where: { id: string }; create: Record<string, unknown>; update: Record<string, unknown>;
    }) => {
      const data = rows.has(where.id) ? update : create;
      rows.set(where.id, structuredClone(data));
      return data;
    }),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
      return rows.get(where.id) ?? null;
    }),
  };
});
vi.mock("./db.server", () => ({
  default: { session: { count: async () => rows.size, upsert, findUnique } },
}));

const shop = "discounto-qa.myshopify.com";
const apiKey = "synthetic-api-key";
const secret = "synthetic-api-secret-for-local-tests-only";
const scopes = "read_products,read_themes,read_discounts,write_discounts,write_app_proxy";
const appUrl = "https://discounto-qa.example.invalid";
const sessionId = `offline_${shop}`;
const endpoint = `https://${shop}/admin/oauth/access_token`;

const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const urlString = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
  if (urlString !== endpoint || init?.method !== "POST" || typeof init.body !== "string") {
    throw new Error("Unexpected outbound request in Shopify SDK fixture");
  }
  const body = JSON.parse(init.body);
  if (body.grant_type === "refresh_token" && body.refresh_token === "qa-original-refresh") {
    return Response.json({
      access_token: "qa-refreshed-access", scope: scopes, expires_in: 3600,
      refresh_token: "qa-refreshed-refresh", refresh_token_expires_in: 60 * 60 * 24 * 30,
    });
  }
  if (body.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange" &&
      body.expiring === "1" &&
      body.requested_token_type === "urn:shopify:params:oauth:token-type:offline-access-token") {
    return Response.json({
      access_token: "qa-new-access", scope: scopes, expires_in: 3600,
      refresh_token: "qa-new-refresh", refresh_token_expires_in: 60 * 60 * 24 * 30,
    });
  }
  throw new Error("Unexpected grant in Shopify SDK fixture");
});

let app: typeof ShopifyServer;
let boundary: typeof sdkBoundary;

beforeAll(async () => {
  vi.stubEnv("SHOPIFY_API_KEY", apiKey);
  vi.stubEnv("SHOPIFY_API_SECRET", secret);
  vi.stubEnv("SHOPIFY_APP_URL", appUrl);
  vi.stubEnv("SHOP_CUSTOM_DOMAIN", "");
  vi.stubEnv("SCOPES", scopes);
  // The Node adapter captures fetch at module initialization.
  vi.stubGlobal("fetch", fetchMock);
  app = await import("./shopify.server");
  ({ boundary } = await import("@shopify/shopify-app-remix/server"));
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  rows.clear();
  upsert.mockClear();
  findUnique.mockClear();
  fetchMock.mockClear();
});

function offlineSession(expires = new Date(Date.now() + 3600_000)) {
  return new Session({
    id: sessionId, shop, state: "", isOnline: false, scope: scopes,
    accessToken: "qa-original-access", expires, refreshToken: "qa-original-refresh",
    refreshTokenExpires: new Date(Date.now() + 30 * 24 * 3600_000),
  });
}

function adminToken(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: `https://${shop}/admin`, dest: `https://${shop}`, aud: apiKey,
    sub: "1234", exp: now + 60, nbf: now, iat: now, jti: "qa-jwt", sid: "qa-sid",
    ...overrides,
  })).toString("base64url");
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}
function adminRequest(token = adminToken()) {
  return new Request(`${appUrl}/app`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    },
  });
}

describe("patched SDK compatibility in Discounto", () => {
  it("round-trips an existing expiring offline session and uses it for an admin request", async () => {
    const session = offlineSession();
    expect(await app.sessionStorage.storeSession(session)).toBe(true);
    expect(rows.get(sessionId)).toMatchObject({
      id: sessionId, shop, isOnline: false, scope: scopes, expires: session.expires,
      accessToken: session.accessToken, refreshToken: session.refreshToken,
      refreshTokenExpires: session.refreshTokenExpires,
    });
    const stored = await app.sessionStorage.loadSession(sessionId);
    expect(stored).toMatchObject({
      id: sessionId, shop, accessToken: session.accessToken, expires: session.expires,
      refreshToken: session.refreshToken, refreshTokenExpires: session.refreshTokenExpires,
    });
    const context = await app.authenticate.admin(adminRequest());
    expect(context.session).toMatchObject({ id: sessionId, shop, isOnline: false });
    expect(context.admin.graphql).toBeTypeOf("function");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(app.apiVersion).toBe("2026-07");
  });

  it("obtains and persists an expiring offline token through the existing embedded auth flow", async () => {
    const context = await app.authenticate.admin(adminRequest());
    expect(context.session).toMatchObject({
      id: sessionId, shop, isOnline: false, accessToken: "qa-new-access", refreshToken: "qa-new-refresh",
    });
    expect(context.session.expires!.getTime()).toBeGreaterThan(Date.now());
    expect(context.session.refreshTokenExpires!.getTime()).toBeGreaterThan(Date.now());
    expect(await app.sessionStorage.loadSession(sessionId)).toMatchObject({
      accessToken: "qa-new-access", refreshToken: "qa-new-refresh",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toMatchObject({
      expiring: "1", requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
    });
  });

  it("refreshes an expired stored offline token in the existing background/admin client path", async () => {
    await app.sessionStorage.storeSession(offlineSession(new Date(Date.now() - 1_000)));
    const context = await app.unauthenticated.admin(shop);
    expect(context.session).toMatchObject({
      id: sessionId, shop, isOnline: false, accessToken: "qa-refreshed-access", refreshToken: "qa-refreshed-refresh",
    });
    expect(await app.sessionStorage.loadSession(sessionId)).toMatchObject({
      accessToken: "qa-refreshed-access", refreshToken: "qa-refreshed-refresh",
      expires: context.session.expires, refreshTokenExpires: context.session.refreshTokenExpires,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toMatchObject({
      grant_type: "refresh_token", refresh_token: "qa-original-refresh",
    });
    expect(upsert).toHaveBeenCalledTimes(2);
    await app.unauthenticated.admin(shop);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an ID token issued for a different application or surface before session lookup", async () => {
    for (const token of [adminToken({ aud: "another-application" }), adminToken({ iss: `https://${shop}/storefront` })]) {
      await expect(app.authenticate.admin(adminRequest(token))).rejects.toMatchObject({ status: 401 });
    }
    expect(findUnique).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("authenticates an existing valid webhook without changing the stored session", async () => {
    await app.sessionStorage.storeSession(offlineSession());
    const payload = JSON.stringify({ current: scopes.split(",") });
    const signature = createHmac("sha256", secret).update(payload).digest("base64");
    const request = (hmac: string) => new Request(`${appUrl}/webhooks/app/scopes_update`, {
      method: "POST",
      body: payload,
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Hmac-Sha256": hmac,
        "X-Shopify-Topic": "app/scopes_update",
        "X-Shopify-Shop-Domain": shop,
        "X-Shopify-Webhook-Id": "qa-webhook",
        "X-Shopify-API-Version": "2026-04",
      },
    });
    const context = await app.authenticate.webhook(request(signature));
    expect(context.shop).toBe(shop);
    expect(context.topic).toBe("APP_SCOPES_UPDATE");
    expect(context.session?.id).toBe(sessionId);
    await expect(app.authenticate.webhook(request("invalid"))).rejects.toMatchObject({ status: 401 });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the SDK-generated App Bridge bounce page rendering through the boundary", async () => {
    const request = new Request(`${appUrl}/auth/session-token?shop=${shop}`, {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
    });
    let response: Response | undefined;
    try {
      await app.authenticate.admin(request);
    } catch (error) {
      if (!(error instanceof Response)) throw error;
      response = error;
    }
    expect(response).toBeDefined();
    const body = await response!.text();
    expect(body).toContain("data-api-key");
    const view = renderToStaticMarkup(boundary.error(new UNSAFE_ErrorResponseImpl(response!.status, response!.statusText, body)));
    expect(view).toContain("<script");
    expect(view).toContain("data-api-key");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders ordinary response body markup as text in the SDK error boundary", () => {
    const view = renderToStaticMarkup(boundary.error(new UNSAFE_ErrorResponseImpl(400, "Bad Request", "<b>literal response</b>")));
    expect(view).toContain("&lt;b&gt;literal response&lt;/b&gt;");
    expect(view).not.toContain("<b>literal response</b>");
  });
});
