import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { catalog } from "./index.mjs";
import { readMessages } from "./messages.mjs";

const assets = new Map(
  [
    ["/", "index.html", "text/html"],
    ["/app.js", "app.js", "text/javascript"],
    ["/style.css", "style.css", "text/css"],
  ].map(([route, name, mime]) => [
    route,
    { mime, data: readFileSync(new URL("./public/" + name, import.meta.url)) },
  ]),
);

export function web(ctx, token) {
  const bearer = Buffer.from("Bearer " + token);
  return createServer((req, res) => {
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
      !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host) ||
      (origin && origin !== "http://" + host) ||
      (req.headers["sec-fetch-site"] && !["none", "same-origin"].includes(req.headers["sec-fetch-site"]))
    )
      return reply(403, {});
    if (req.method !== "GET") return reply(405, {});
    const asset = assets.get(req.url);
    if (asset) return reply(200, asset.data, asset.mime);
    const auth = Buffer.from(req.headers.authorization || "");
    if (auth.length !== bearer.length || !timingSafeEqual(auth, bearer)) return reply(401, {});
    try {
      if (req.url === "/api/index") return reply(200, catalog(ctx));
      const key = /^\/api\/sessions\/([a-f0-9]{64})$/.exec(req.url)?.[1];
      if (!key) return reply(404, {});
      const record = catalog(ctx, key);
      if (!record) return reply(404, {});
      return reply(200, readMessages(record));
    } catch {
      return reply(500, { error: "unavailable" });
    }
  });
}
