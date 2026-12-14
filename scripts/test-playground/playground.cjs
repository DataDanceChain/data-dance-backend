"use strict";
const { createServer } = require("node:http");
const { randomBytes, createHash } = require("node:crypto");
const issuer = "https://test-api.datadance.ai";
const base = "/developers/playground/";
const redirect = issuer + base + "callback";
const cookie = "__Host-ddc_playground";
const random = () => randomBytes(32).toString("base64url");
const copy = {
  en: [
    "Test sign-in",
    "Test account only. This example requests identity and immediately revokes the access token.",
    "Authorization round trip including user time",
    "Exchange code",
    "Read identity",
    "Revoke token",
    "Start test",
    "Cancelled",
    "Could not finish. Try again.",
    "Identity verified",
    "Test expired or invalid. Start again.",
  ],
  zh: [
    "測試登入",
    "僅限測試帳號。讀取身分後會立即撤銷存取權杖。",
    "授權往返（含操作時間）",
    "換票",
    "讀取身分",
    "撤銷權杖",
    "開始測試",
    "已取消",
    "未能完成，請重試。",
    "身分驗證成功",
    "測試已失效，請重新開始。",
  ],
  ja: [
    "ログインテスト",
    "テスト用アカウントのみ。本人情報の取得後、アクセストークンを直ちに無効にします。",
    "認証（操作時間を含む）",
    "コード交換",
    "本人情報の取得",
    "トークン無効化",
    "テスト開始",
    "キャンセル済み",
    "失敗しました。再試行してください。",
    "本人確認完了",
    "無効です。再試行してください。",
  ],
  ko: [
    "로그인 테스트",
    "테스트 계정만 사용하세요. 신원을 확인한 후 즉시 토큰을 폐기합니다.",
    "인증 (사용자 조작 시간 포함)",
    "코드 교환",
    "신원 확인",
    "토큰 폐기",
    "테스트 시작",
    "취소됨",
    "실패했습니다. 다시 시도하세요.",
    "신원 확인됨",
    "유효하지 않습니다. 다시 시작하세요.",
  ],
};
function makeServer(
  { environment, clientId, secret },
  transport = (url, options) => fetch(url, options)
) {
  if (
    environment !== "test" ||
    !/^sso_[\w-]+$/.test(clientId) ||
    !/^ddc_sso_secret_[\w-]{30,}$/.test(secret)
  )
    throw Error("A dedicated TEST registration is required");
  const basic =
    "Basic " + Buffer.from(clientId + ":" + secret).toString("base64");
  const flows = new Map();
  const lifetime = 600000;
  const prune = () => {
    for (const [key, tx] of flows)
      if (Date.now() - tx.start >= lifetime) flows.delete(key);
  };
  const timer = setInterval(prune, 30000);
  timer.unref();
  const submit = (path, params) =>
    transport(issuer + path, {
      method: "POST",
      headers: { Authorization: basic },
      body: new URLSearchParams(params),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  async function run(code, tx) {
    const report = { steps: [[2, 0, Date.now() - tx.start]], message: 8 };
    let token;
    async function step(i, operation) {
      const start = performance.now();
      const row = [i, 0, 0];
      report.steps.push(row);
      try {
        const response = await operation();
        row[1] = response.status;
        if (!response.ok) throw Error();
        return await response.json();
      } finally {
        row[2] = Math.round(performance.now() - start);
      }
    }
    try {
      const t = await step(3, () =>
        submit("/oauth/token", {
          grant_type: "authorization_code",
          code,
          redirect_uri: redirect,
          code_verifier: tx.verifier,
        })
      );
      if (typeof t.access_token !== "string" || !t.access_token) return report;
      token = t.access_token;
      if (
        t.resource !== issuer + "/partner/sso" ||
        t.token_type !== "Bearer" ||
        t.scope !== "sso:identity"
      )
        return report;
      const me = await step(4, () =>
        transport(issuer + "/partner/sso/me", {
          headers: { Authorization: "Bearer " + token },
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        })
      );
      if (me.client_id === clientId && typeof me.sub === "string" && me.sub)
        report.message = 9;
    } catch {
      report.message = 8;
    } finally {
      if (token) {
        try {
          const status = await step(5, () =>
            submit("/oauth/revoke", { token })
          );
          if (!status.revoked) report.message = 8;
        } catch {
          report.message = 8;
        }
      }
    }
    return report;
  }
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "strict-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'; form-action 'self' https://test-app.datadance.ai; base-uri 'none'; style-src 'unsafe-inline'"
    );
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const stop = (status) => {
      res.statusCode = status;
      res.end();
    };
    const go = (location) => {
      res.writeHead(303, { Location: location });
      res.end();
    };
    try {
      if (req.headers.host !== "test-api.datadance.ai") return stop(404);
      const url = new URL(req.url, issuer);
      if (url.origin !== issuer) return stop(404);
      const id = (req.headers.cookie || "")
        .split(/;\s*/)
        .find((v) => v.startsWith(cookie + "="))
        ?.slice(cookie.length + 1);
      prune();
      const tx = flows.get(id);
      if (req.method === "POST" && url.pathname === base + "start") {
        if (req.headers.origin !== issuer) return stop(403);
        if (flows.size >= 500) return stop(429);
        const key = random(),
          state = random(),
          verifier = random();
        flows.set(key, { start: Date.now(), state, verifier });
        res.setHeader(
          "Set-Cookie",
          cookie +
            "=" +
            key +
            "; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax"
        );
        return go(
          issuer +
            "/oauth/authorize?" +
            new URLSearchParams({
              client_id: clientId,
              redirect_uri: redirect,
              response_type: "code",
              scope: "sso:identity",
              state,
              code_challenge_method: "S256",
              code_challenge: createHash("sha256")
                .update(verifier)
                .digest("base64url"),
            })
        );
      }
      const q = url.searchParams;
      if (req.method === "GET" && url.pathname === base + "callback") {
        if (
          !tx ||
          !tx.state ||
          q.getAll("state").length !== 1 ||
          q.get("state") !== tx.state
        )
          return go(base + "invalid");
        flows.delete(id);
        let report = { message: 10, steps: [] };
        if (
          q.getAll("iss").length <= 1 &&
          (!q.has("iss") || q.get("iss") === issuer)
        ) {
          if (q.get("error") === "access_denied" && !q.has("code"))
            report.message = 7;
          if (!q.has("error") && q.getAll("code").length === 1 && q.get("code"))
            report = await run(q.get("code"), tx);
        }
        flows.set(id, { report, start: Date.now() });
        return go(base + "result");
      }
      if (
        req.method !== "GET" ||
        ![base, base + "result", base + "invalid"].includes(url.pathname)
      )
        return stop(404);
      const report =
        url.pathname === base
          ? null
          : (url.pathname === base + "result" && tx?.report) || {
              message: 10,
              steps: [],
            };
      const lang = (req.headers["accept-language"] || "")
        .slice(0, 2)
        .toLowerCase();
      const t = Object.hasOwn(copy, lang) ? copy[lang] : copy.en;
      res.end(`<!doctype html><html lang="${
        t === copy.en ? "en" : lang
      }"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DataDance Developer · TEST</title>
   <style>:root{color-scheme:light dark}body{max-width:34rem;margin:10vh auto;padding:20px;font:16px/1.5 system-ui}button{border:0;border-radius:30px;padding:14px 22px;background:CanvasText;color:Canvas;font:inherit;cursor:pointer}li{padding:6px 0}</style>
   <b>DataDance Developer · TEST</b><h1>${t[0]}</h1><p>${t[1]}</p>
   ${
     report
       ? "<ol>" +
         report.steps
           .map(
             ([i, status, ms]) =>
               "<li>" +
               t[i] +
               " · " +
               (i === 2 ? "↩" : status ? "HTTP " + status : "—") +
               " · " +
               ms +
               " ms</li>"
           )
           .join("") +
         "</ol><strong>" +
         t[report.message] +
         "</strong>"
       : ""
   }
   <form method="post" action="${base}start"><p><button>${
        t[6]
      }</button></p></form></html>`);
    } catch {
      stop(500);
    }
  });
  server.on("close", () => clearInterval(timer));
  return server;
}
if (require.main === module)
  makeServer({
    environment: process.env.SSO_ENVIRONMENT,
    clientId: process.env.PLAYGROUND_TEST_ID,
    secret: process.env.PLAYGROUND_TEST_SECRET,
  }).listen(18564, "127.0.0.1");
module.exports = { makeServer };
