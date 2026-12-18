import { request } from "node:https";
import { isIP } from "node:net";

// A completed TLS exchange is sufficient for the vendor reachability test.
// Never follow redirects or send Claude credentials, cookies or model traffic.
function probe(url: URL, echo: boolean) {
  return new Promise<string>((resolve, reject) => {
    const req = request(url, { method: echo ? "GET" : "HEAD", agent: false, rejectUnauthorized: true }, res => {
      if (!echo) {
        resolve("");
        return res.destroy();
      }
      if (res.statusCode !== 200) {
        reject();
        return res.destroy();
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", chunk => {
        body += chunk;
        if (body.length > 1024) { reject(); res.destroy(); }
      });
      res.on("end", () => resolve(body.trim()));
    });
    const timeout = setTimeout(() => { req.destroy(); reject(); }, 7000);
    req.on("close", () => clearTimeout(timeout));
    req.on("error", reject);
    req.end();
  });
}

function address(ip: unknown) {
  if (typeof ip !== "string" || ip.includes("%") || !isIP(ip)) throw new Error("Expected a valid IP address");
  return isIP(ip) === 6 ? new URL("https://[" + ip + "]").hostname : ip;
}

export async function checkEgress(endpoint?: string, expected?: string, send = probe) {
  if (!!endpoint !== !!expected) throw new Error("Specify both --ip-url and --expect-ip");
  let url: URL | undefined;
  if (endpoint) {
    try {
      url = new URL(endpoint);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    } catch { throw new Error("Expected an HTTPS echo URL without credentials, query or fragment"); }
  }
  const match = expected && address(expected);
  const hosts = ["api.anthropic.com", "platform.claude.com"];
  const tls = await Promise.all(hosts.map(async host => {
    try { await send(new URL("https://" + host), false); return { host, reachable: true }; }
    catch { return { host, reachable: false }; }
  }));
  let echo = "unverified";
  if (url) {
    try {
      const body = await send(url, true);
      echo = address(body.startsWith("{") ? JSON.parse(body).ip : body) === match ? "match" : "mismatch";
    } catch { echo = "unavailable"; }
  }
  return { tls, echo, vendorEgress: "unverified", ok: tls.every(t => t.reachable) && (!url || echo === "match") };
}
