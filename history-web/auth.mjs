import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

export const minPasswordLength = 5;

const derive = promisify(scrypt);
const random = () => randomBytes(32).toString("hex");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const hash = (password, salt) =>
  derive(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });

function privateFile(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077))
    throw Error("Unsafe Web access file");
  return st;
}

// Honor an explicit legacy read-only installation only until the owner sets a password.
function legacyGuest(dir) {
  const path = join(dir, "access");
  const st = privateFile(path);
  if (!st) return false;
  if (st.size > 32) throw Error("Unsafe access configuration");
  const mode = readFileSync(path, "utf8").trim();
  if (mode === "loopback") return true;
  if (mode === "token") return false;
  throw Error("Unknown access mode");
}

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function openAuth({ dir, center }, now = Date.now) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077 || realpathSync(dir) !== dir)
    throw Error("Unsafe Web directory");
  const guest = legacyGuest(dir);
  const file = join(dir, "auth.sqlite");
  if (!privateFile(file)) closeSync(openSync(file, "wx", 0o600));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=4000;
    CREATE TABLE IF NOT EXISTS accounts(center TEXT PRIMARY KEY, username TEXT, salt TEXT, verifier TEXT);
    CREATE TABLE IF NOT EXISTS logins(center TEXT, id TEXT PRIMARY KEY, salt TEXT, expires INTEGER);`);
  const lookup = db.prepare("SELECT * FROM accounts WHERE center=?");
  const account = () => lookup.get(center);
  const mode = () => (account() ? "login" : guest ? "guest" : "setup");

  // Only the local CLI calls this. Account rotation and revocation are one transaction.
  async function setAccount(username, password) {
    username = username.trim();
    if (!username || username.length > 64 || /[\x00-\x1f\x7f]/.test(username))
      throw Error("用户名应为 1 至 64 个字符，不能含控制字符。");
    if (!password.trim() || [...password].length < minPasswordLength || password.length > 256)
      throw Error(`密码长度应为 ${minPasswordLength} 至 256 个字符，且不能全为空格。`);
    const salt = random(),
      verifier = (await hash(password, salt)).toString("hex");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT OR REPLACE INTO accounts VALUES (?,?,?,?)").run(center, username, salt, verifier);
      db.prepare("DELETE FROM logins WHERE center=?").run(center);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // Loopback cookies span ports. Require both an HttpOnly cookie and a per-origin browser value.
  const cookie = (req) => "cli_remote_" + (req.headers.host.split(":")[1] || "80");
  function key(req) {
    const token = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    const prefix = cookie(req) + "=";
    const secret = req.headers.cookie
      ?.split(/;\s*/)
      .find((c) => c.startsWith(prefix))
      ?.slice(prefix.length);
    return token && /^[a-f0-9]{64}$/.test(secret) ? digest(token + secret) : "";
  }
  const find = db.prepare(
    "SELECT username,expires FROM logins JOIN accounts USING(center,salt) WHERE center=? AND id=? AND expires>?",
  );
  function session(req) {
    const time = now(),
      row = find.get(center, key(req), time);
    if (row) return { username: row.username, remaining: row.expires - time };
  }
  function setCookie(req, res, value, seconds) {
    res.setHeader(
      "Set-Cookie",
      cookie(req) + "=" + value + "; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=" + seconds,
    );
  }
  function logout(req, res) {
    db.prepare("DELETE FROM logins WHERE center=? AND id=?").run(center, key(req));
    setCookie(req, res, "", 0);
  }
  let busy = false,
    failures = [],
    generation;
  async function login(req, res, data) {
    const row = account(),
      username = data?.username,
      password = data?.password;
    if (
      typeof username !== "string" ||
      username.length > 64 ||
      typeof password !== "string" ||
      password.length > 256
    )
      throw new AuthError(400, "请填写有效的用户名和密码。");
    if (generation !== row?.salt) {
      generation = row?.salt;
      failures = [];
    }
    failures = failures.filter((t) => t > now() - 60000);
    if (busy || failures.length >= 5) throw new AuthError(429, "登录尝试过多，请稍后再试。");
    busy = true;
    try {
      if (
        !row ||
        !timingSafeEqual(await hash(password, row.salt), Buffer.from(row.verifier, "hex")) ||
        username.trim() !== row.username ||
        account()?.salt !== row.salt
      ) {
        failures.push(now());
        throw new AuthError(401, "用户名或密码错误。");
      }
      failures = [];
      const token = random(),
        secret = random(),
        expires = now() + 12 * 3600000;
      db.prepare("DELETE FROM logins WHERE center=? AND (expires<=? OR id=?)").run(center, now(), key(req));
      db.prepare("INSERT INTO logins VALUES(?,?,?,?)").run(center, digest(token + secret), row.salt, expires);
      db.prepare(
        "DELETE FROM logins WHERE center=? AND rowid NOT IN (SELECT rowid FROM logins WHERE center=? ORDER BY rowid DESC LIMIT 32)",
      ).run(center, center);
      setCookie(req, res, secret, 12 * 3600);
      return { token };
    } finally {
      busy = false;
    }
  }
  return { mode, setAccount, login, session, logout, close: () => db.close() };
}
