"use strict";
const assert = require("node:assert/strict"),
  test = require("node:test"),
  crypto = require("node:crypto");
const req = require("node:module").createRequire(
  process.env.B + "/package.json"
);
const express = req("express"),
  request = req("supertest");
const prisma = req("./test/helpers/mockPrisma").installMockPrisma();
require.cache[req.resolve("@prisma/client")].exports = {
  PrismaClient: class {
    constructor() {
      return prisma;
    }
  },
};
const issuer = "https://test-api.datadance.ai",
  base = "/developers/playground/";
Object.assign(process.env, {
  LOG_LEVEL: "error",
  SSO_ENVIRONMENT: "test",
  SSO_TGE_ENABLED: "true",
  SSO_TGE_CLIENT_ID: "unrelated-test",
  SSO_TGE_CLIENT_NAME: "Demo",
  SSO_TGE_CLIENT_SECRET_SHA256: crypto.randomBytes(32).toString("hex"),
  SSO_TGE_REDIRECT_URIS: "https://example.test/callback",
  PUBLIC_BASE_URL: issuer,
  APP_PUBLIC_URL: "https://test-app.datadance.ai",
  JWT_SECRET: crypto.randomBytes(48).toString("hex"),
  JWT_EXPIRES_IN: "1h",
});
const api = express();
api.use(express.json(), express.urlencoded({ extended: true }));
api.use("/partner/sso", req("./src/routes/partnerTgeRoutes"));
api.use("/", req("./src/routes/oauthRoutes"));
const { decideConsent } = req("./src/services/oauthService");
const { createDeveloperClient } = req("./src/services/ssoDeveloperClient");
const { makeServer } = require("./playground.cjs");
const user = {
  id: "synthetic_play_user",
  email: "play@example.test",
  isOrganization: false,
  userType: "regular",
  createdAt: new Date(),
  walletAddress: null,
};
prisma.user.rows.push(user);
test("dedicated TEST application exercises DDC routes, cancellation, state isolation and revocation", async (t) => {
  const { clientId, clientSecret: secret } = await createDeveloperClient({
    client_name: "Playground",
    contact_email: "dev@example.test",
    redirect_uris: [issuer + base + "callback"],
  });
  assert.throws(() =>
    makeServer({ environment: "production", clientId, secret })
  );
  const server = makeServer({ environment: "test", clientId, secret });
  const app = () => request(server);
  const host = "test-api.datadance.ai";
  const click = () =>
    app()
      .post(base + "start")
      .set("Host", host)
      .set("Origin", issuer);
  const calls = [];
  const original = global.fetch;
  t.after(() => (global.fetch = original));
  global.fetch = async (url, opts) => {
    const u = new URL(url);
    assert.equal(u.origin, issuer);
    const result = await request(api)
      [opts.method === "POST" ? "post" : "get"](u.pathname)
      .set(opts.headers)
      .type("form")
      .send(opts.body?.toString());
    calls.push([u.pathname, result.status]);
    return new Response(JSON.stringify(result.body), { status: result.status });
  };
  await app()
    .post(base + "start")
    .set("Host", host)
    .set("Origin", "https://example.test")
    .expect(403);
  await app().get(base).set("Host", "api.datadance.ai").expect(404);
  for (const allow of [false, true]) {
    const start = await click().expect(303);
    const cookie = start.headers["set-cookie"][0].split(";")[0];
    const to = new URL(start.headers.location);
    assert.equal(to.searchParams.get("scope"), "sso:identity");
    assert(!to.href.includes(secret));
    const auth = await request(api)
      .get(to.pathname + to.search)
      .expect(302);
    const id = new URL(auth.headers.location).searchParams.get("request");
    const cb = new URL(
      await decideConsent(user, id, allow, {
        kind: "user_jwt",
        initiatorNonce: auth.headers["set-cookie"][0]
          .split(";")[0]
          .split("=")[1],
      })
    );
    const get = (path) =>
      app().get(path).set("Host", host).set("Cookie", cookie);
    await get(base + "callback?state=wrong")
      .expect(303)
      .expect("Location", base + "invalid");
    await app()
      .get(cb.pathname + cb.search)
      .set("Host", host)
      .expect(303)
      .expect("Location", base + "invalid");
    await get(cb.pathname + cb.search)
      .expect(303)
      .expect("Location", base + "result");
    const result = await get(base + "result").expect(200);
    assert(
      ![
        user.id,
        user.email,
        secret,
        "ddc_tge_",
        cb.searchParams.get("state"),
      ].some((x) => result.text.includes(x))
    );
    assert.deepEqual(
      calls,
      allow
        ? [
            ["/oauth/token", 200],
            ["/partner/sso/me", 200],
            ["/oauth/revoke", 200],
          ]
        : []
    );
    assert(result.text.includes(allow ? "Identity verified" : "Cancelled"));
    await get(cb.pathname + cb.search)
      .expect(303)
      .expect("Location", base + "invalid");
  }
  assert.equal(calls.length, 3);
  if (process.env.PLAY_CHROME !== "yes") return;
  const { chromium } = require(process.env.HOME +
    "/Projects/living-world/node_modules/playwright-core");
  const browser = await chromium.launch({
    channel: "chrome",
    args: [
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
      "--no-proxy-server",
    ],
  });
  t.after(() => browser.close());
  const c = await browser.newContext({
    locale: "zh-TW",
    serviceWorkers: "block",
  });
  let consentId;
  const http = require("node:http");
  let local;
  const proxy = http.createServer(async (incoming, res) => {
    const url = new URL(incoming.url, local);
    if (url.pathname === "/synthetic-consent") {
      const cookie = incoming.headers.cookie
        .split("; ")
        .find((x) => x.startsWith("__Host-ddc_authz="));
      const location = await decideConsent(user, consentId, true, {
        kind: "user_jwt",
        initiatorNonce: cookie.split("=")[1],
      });
      const target = new URL(location);
      assert.equal(target.origin, issuer);
      res.writeHead(303, { location: target.pathname + target.search });
      return res.end();
    }
    if (url.searchParams.get("request")) {
      consentId = url.searchParams.get("request");
      res.setHeader("Content-Type", "text/html");
      return res.end(
        '<form method="post" action="/synthetic-consent"><button>Approve TEST</button></form>'
      );
    }
    if (!url.pathname.startsWith(base) && url.pathname !== "/oauth/authorize") {
      res.writeHead(404);
      return res.end();
    }
    const x = request(url.pathname.startsWith(base) ? server : api)
      [incoming.method.toLowerCase()](url.pathname + url.search)
      .set("Host", host);
    const h = incoming.headers;
    for (const key of ["origin", "cookie", "accept-language"])
      if (h[key]) x.set(key, h[key] === local ? issuer : h[key]);
    const response = await x;
    const headers = {};
    for (const key of [
      "location",
      "content-type",
      "set-cookie",
      "content-security-policy",
      "referrer-policy",
      "cache-control",
    ]) {
      if (response.headers[key]) headers[key] = response.headers[key];
    }
    if (headers.location) {
      const target = new URL(headers.location, issuer);
      assert([issuer, "https://test-app.datadance.ai"].includes(target.origin));
      headers.location = target.pathname + target.search;
    }
    res.writeHead(response.status, headers);
    res.end(response.text || "");
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => proxy.close());
  local = "http://127.0.0.1:" + proxy.address().port;
  const page = await c.newPage();
  page.setDefaultTimeout(3500);
  await page.goto(local + base);
  await page.getByRole("button", { name: "開始測試" }).click();
  await page.getByRole("button", { name: "Approve TEST" }).click();
  await page.getByText("身分驗證成功").waitFor();
  assert.equal(page.url(), local + base + "result");
  assert.equal(calls.length, 6);
  await page.screenshot({ path: "test-result.png" });
});
