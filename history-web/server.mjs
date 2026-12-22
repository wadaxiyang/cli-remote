import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { openAuth, AuthError } from "./auth.mjs";
import { openNightly, TaskError } from "./nightly.mjs";
import { catalog } from "./index.mjs";
import { readMessages } from "./messages.mjs";

const assets = new Map(
  [
    ["/", "index.html", "text/html"],
    ["/nightly.js", "nightly.js", "text/javascript"],
    ["/schedule.js", "schedule.js", "text/javascript"],
    ["/nightly.css", "nightly.css", "text/css"],
    ["/app.js", "app.js", "text/javascript"],
    ["/style.css", "style.css", "text/css"],
  ].map(([route, name, mime]) => [
    route,
    { mime, data: readFileSync(new URL("./public/" + name, import.meta.url)) },
  ]),
);

export function web(ctx, auth = openAuth(ctx)) {
  let nightly;
  function startNightly() {
    if (nightly || auth.mode() !== "login") return;
    try {
      nightly = openNightly(ctx);
      nightly.start();
    } catch {
      console.error("Nightly storage unavailable");
    }
  }
  const server = createServer(async (req, res) => {
    const reply = (code, data, mime = "application/json") => {
      res.writeHead(code, {
        "Content-Type": mime + "; charset=utf-8",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    };
    const host = req.headers.host ?? "";
    const origin = req.headers.origin;
    if (
      req.socket.remoteAddress !== "127.0.0.1" ||
      !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host) ||
      (origin && origin !== "http://" + host) ||
      (req.headers["sec-fetch-site"] && !["none", "same-origin"].includes(req.headers["sec-fetch-site"]))
    )
      return reply(403, {});
    const tasks = req.url === "/api/nightly";
    const report = /^\/api\/nightly\/([a-f0-9-]{36})$/.exec(req.url);
    const account = ["/api/login", "/api/logout"].includes(req.url);
    const post = req.method === "POST";
    if (account ? !post : req.method !== "GET" && !(tasks && post)) return reply(405, {});
    try {
      const asset = assets.get(req.url);
      if (asset) {
        const data =
          req.url === "/"
            ? Buffer.from(asset.data.toString().replace("<body>", '<body data-access="' + auth.mode() + '">'))
            : asset.data;
        return reply(200, data, asset.mime);
      }
      let data;
      if (post) {
        if (origin !== "http://" + host || req.headers["content-type"] !== "application/json")
          return reply(403, {});
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          if ((bytes += chunk.length) > (account ? 8192 : 65536)) return reply(413, {});
          chunks.push(chunk);
        }
        try {
          data = JSON.parse(Buffer.concat(chunks));
        } catch {
          return reply(400, {});
        }
      }
      if (account) {
        if (req.url === "/api/logout") {
          auth.logout(req, res);
          return reply(200, {});
        }
        const session = await auth.login(req, res, data);
        startNightly();
        return reply(200, session);
      }
      const login = auth.session(req);
      if (auth.mode() === "guest") {
        if (tasks || report) return reply(403, {});
      } else if (!login) return reply(401, {});
      if ((tasks || report) && !nightly) return reply(503, {});
      if (report) return reply(200, nightly.report(report[1]));
      if (tasks) {
        if (post) nightly.change(data);
        return reply(200, nightly.snapshot());
      }
      if (req.url === "/api/index") return reply(200, { ...catalog(ctx), login });
      const key = /^\/api\/sessions\/([a-f0-9]{64})$/.exec(req.url)?.[1];
      if (!key) return reply(404, {});
      const record = catalog(ctx, key);
      if (!record) return reply(404, {});
      return reply(200, readMessages(record));
    } catch (error) {
      if (error instanceof AuthError) return reply(error.status, { error: error.message });
      if (error instanceof TaskError) return reply(400, { error: error.message });
      return reply(500, { error: "unavailable" });
    }
  });
  server.once("listening", startNightly);
  server.once("close", () => {
    auth.close();
    nightly?.close();
  });
  return server;
}
