import assert from "node:assert/strict";
import { openAuth } from "../auth.mjs";
import { web } from "../server.mjs";

export const credentials = { username: "测试账号", password: "a memorable test phrase" };

export async function startWeb(t, ctx, now, port = 0) {
  const auth = openAuth(ctx, now);
  const server = web(ctx, auth);
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  t.after(() => server.listening && stop());
  const stop = () => new Promise((resolve) => server.close(resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = (path, data, headers = {}) =>
    fetch(url + "/api/" + path, {
      method: "POST",
      headers: { connection: "close", origin: url, "content-type": "application/json", ...headers },
      body: JSON.stringify(data),
    });
  async function login(data = credentials) {
    const response = await post("login", data);
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly; SameSite=Strict; Max-Age=43200/);
    return { authorization: "Bearer " + (await response.json()).token, cookie: cookie.split(";")[0] };
  }
  async function setup() {
    await auth.setAccount(credentials.username, credentials.password);
    return login();
  }
  return { url, post, login, setup, stop };
}
