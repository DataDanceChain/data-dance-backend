// DDC isolated TEST only. Container has no network. The socket only serves the TEST API.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const { makeServer } = require("./playground.cjs");
const issuer = "https://test-api.datadance.ai";
function testTransport(url, opts) {
  const path = new URL(url).pathname;
  const method = opts.method || "GET";
  if (
    url !== issuer + path ||
    ![
      "POST /oauth/token",
      "GET /partner/sso/me",
      "POST /oauth/revoke",
    ].includes(method + " " + path)
  )
    throw Error("Invalid TEST request");
  return new Promise((resolve, reject) => {
    const headers = {
      ...opts.headers,
      Host: "test-api.datadance.ai",
      "X-Forwarded-Proto": "https",
      Accept: "application/json",
    };
    if (opts.body)
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    const r = http.request(
      {
        socketPath: "/test-api/api.sock",
        path,
        method,
        headers,
        signal: opts.signal,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let n = 0;
        res.on("data", (chunk) => {
          n += chunk.length;
          if (n > 65536) res.destroy(new Error("Response too large"));
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            ok: res.statusCode === 200,
            json: async () =>
              JSON.parse(Buffer.concat(chunks).toString("utf8")),
          })
        );
      }
    );
    r.on("error", reject);
    r.end(opts.body?.toString());
  });
}
if (require.main === module) {
  if (
    process.env.SSO_ENVIRONMENT !== "test" ||
    !fs.statSync("/test-api/api.sock").isSocket()
  )
    throw Error("Invalid TEST runtime");
  const file = "/test-config/registration.json";
  const st = fs.statSync(file);
  if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid())
    throw Error("Invalid TEST credential permissions");
  const { clientId, secret } = JSON.parse(fs.readFileSync(file, "utf8"));
  const socket = "/test-out/console.sock";
  if (fs.existsSync(socket)) {
    if (!fs.lstatSync(socket).isSocket()) throw Error("Invalid TEST listener");
    fs.unlinkSync(socket);
  }
  process.umask(0o007);
  makeServer({ environment: "test", clientId, secret }, testTransport).listen(
    socket,
    () => fs.chmodSync(socket, 0o660)
  );
}
module.exports = { testTransport };
