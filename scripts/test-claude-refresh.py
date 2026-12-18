"""Guest-only integration test. See docs/claude-linux.md for the offline VM layout."""
import concurrent.futures
import http.server
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import threading
import time
import uuid


ROOT = Path("/lab/data")
CA = "/etc/ssl/certs/test.pem"
SCOPES = ["user:inference", "user:profile", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload"]
OLD = "fixture-" + uuid.uuid4().hex
NEW = "fixture-" + uuid.uuid4().hex
REFRESHES = []
MESSAGES = []
EVENTS = []
LOCK = threading.Lock()


def prepare():
    if os.geteuid() or [name for _, name in socket.if_nameindex()] != ["lo"]:
        raise RuntimeError("Only run as guest root in a disposable VM without network devices")
    if ROOT.resolve() != ROOT or {p.name for p in ROOT.iterdir()} != {"projects", "sessions", "backups"}:
        raise RuntimeError("Expected empty fixture directories")
    for path in ROOT.iterdir():
        if path.is_symlink() or not path.is_dir() or any(path.iterdir()):
            raise RuntimeError("Unexpected account data")
    os.umask(0o077)
    for name, data in [
        (".credentials.json", {"claudeAiOauth": {
            "accessToken": OLD, "refreshToken": OLD, "expiresAt": int(time.time() * 1000) - 900000,
            "scopes": SCOPES, "subscriptionType": "max", "rateLimitTier": "default_claude_max_20x",
        }}),
        (".claude.json", {"hasCompletedOnboarding": True, "oauthAccount": {
            "accountUuid": str(uuid.uuid4()), "organizationUuid": str(uuid.uuid4()),
            "emailAddress": "test@example.invalid",
        }}),
    ]:
        with (ROOT / name).open("x") as f:
            json.dump(data, f)
            os.fchown(f.fileno(), 1000, 1000)
    for letter in "ab":
        project = ROOT / "projects" / (letter * 64)
        project.mkdir(mode=0o700)
        os.chown(project, 1000, 1000)


def stream(model):
    events = [
        {"type": "message_start", "message": {
            "id": "msg_test", "type": "message", "role": "assistant", "content": [], "model": model,
            "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 0},
        }},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None},
         "usage": {"output_tokens": 1}},
        {"type": "message_stop"},
    ]
    return "".join("event: " + e["type"] + "\ndata: " + json.dumps(e) + "\n\n" for e in events).encode()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        response, status, mime = b"{}", 200, "application/json"
        path = self.path.partition("?")[0]
        if path.endswith("/oauth/token"):
            with LOCK:
                REFRESHES.append(OLD.encode() in body)
                first = len(REFRESHES) == 1
            if first:
                time.sleep(1)
                response = json.dumps({
                    "access_token": NEW, "refresh_token": NEW, "expires_in": 3600,
                    "token_type": "Bearer", "scope": " ".join(SCOPES),
                }).encode()
            else:
                status, response = 400, b'{"error":"invalid_grant"}'
        elif path.endswith("/messages"):
            MESSAGES.append(self.headers.get("Authorization") == "Bearer " + NEW)
            response, mime = stream(json.loads(body)["model"]), "text/event-stream"
        elif "event" in path:
            EVENTS.append(True)
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)

    do_GET = do_POST


def run(letter):
    env = {
        "HOME": "/lab", "CLAUDE_CONFIG_DIR": str(ROOT), "LANG": "C.UTF-8", "SHELL": "/bin/bash",
        "PATH": "/usr/bin:/bin", "CLI_REMOTE_CC_PROGRAM": "/vendor", "CLI_REMOTE_CC_ID": "c" * 64,
        "CLAUDE_CODE_PROJECT_DIR_NAME": letter * 64, "NODE_EXTRA_CA_CERTS": CA, "DISABLE_AUTOUPDATER": "1",
        "DISABLE_TELEMETRY": "1", "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL": "1",
    }
    options = dict(env=env, cwd="/work", user=1000, group=1000, extra_groups=[], stdin=subprocess.DEVNULL,
                   capture_output=True, timeout=100)
    probe = subprocess.run(["/bin/launcher", "--cli-remote-check"], **options)
    if probe.returncode or probe.stdout.strip() != b"cli-remote-linux-v2":
        raise RuntimeError("namespace verification failed")
    return subprocess.run([
        "/bin/launcher", "--print", "test", "--tools", "", "--max-turns", "1",
        "--output-format", "json", "--session-id", str(uuid.uuid4()),
    ], **options).returncode


if __name__ == "__main__":
    prepare()
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(CA, "/test.key")
    with http.server.ThreadingHTTPServer(("127.0.0.1", 443), Handler) as server:
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                results = list(pool.map(run, "ab"))
        finally:
            server.shutdown()
            thread.join()
    saved = json.loads((ROOT / ".credentials.json").read_text())["claudeAiOauth"]
    updated = saved["refreshToken"] == NEW and saved["accessToken"] == NEW
    print("exit", results, "refreshes", len(REFRESHES), "fresh", sum(MESSAGES), "saved", updated, "event paths", len(EVENTS))
    if results != [0, 0] or REFRESHES != [True] or MESSAGES != [True, True] or not updated:
        raise RuntimeError("concurrent refresh failed")
