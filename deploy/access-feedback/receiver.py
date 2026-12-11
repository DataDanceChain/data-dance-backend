"""DDC's login-free, manual access feedback receiver. Activated on a private Unix socket."""
import base64
import binascii
import hashlib
import ipaddress
import io
import json
import os
import re
import socket
import socketserver
import sqlite3
import time
import sys
import uuid
from http.server import BaseHTTPRequestHandler
from pathlib import Path

# Production ships an isolated, hash-pinned Pillow wheel next to this file.
if (Path(__file__).resolve().parent / "vendor").is_dir():
    sys.path.insert(0, str(Path(__file__).resolve().parent / "vendor"))
from PIL import Image, UnidentifiedImageError

ROUTE = "/api/app/access-feedback"
ORIGIN = "https://app.datadance.ai"
MAX_IMAGE = 180 * 1024
MAX_BODY = 256 * 1024
MAX_PIXELS = 12_000_000
RETENTION = 7 * 24 * 3600
MAX_ROWS = 1500
FLOWS = {"wallet", "email", "planet", "sso"}
CATEGORIES = {"provider_not_open", "no_return", "login_again", "no_code", "code_declined",
              "blank", "assets_missing", "invite_stuck", "other"}
REASONS = {"service", "callback", "maintenance", "http_5xx"}
PRIVATE_TEXT = re.compile(
    r"[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}|\b0x[A-Fa-f\d]{40,}\b|"
    r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.|"
    r"\bBearer\s+\S+|(?:https?://|[?&#])\S*(?:token|code|key)\s*=|"
    r"\b(?:password|passcode|access_token|id_token|private.key|otp|api.key)\s*[:=]\s*\S+|"
    r"(?:密码|密碼|验证码|驗證碼|verification code|one.time code)\s*[:：=]?\s*\d{4,8}|"
    r"(?<!\d)\d{6}(?!\d)|(?<!\d)(?:\d[ -]?){13,19}(?!\d)|"
    r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----", re.I)


AUTO_REASONS = REASONS | {"slow", "offline", "connection", "restricted_environment"}
BROWSERS = {"chrome", "safari", "edge", "firefox", "other"}
DEVICES = {"ios", "android", "desktop"}
HOSTS = {"wechat", "wecom", "qq", "dingtalk", "feishu", "weibo", "douyin", "alipay", "other"}


class Reject(Exception):
    def __init__(self, status=400):
        self.status = status


def distinct_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise Reject()
    return obj


def normalized_jpeg(value):
    if not value or len(value) > 4 * ((MAX_IMAGE + 2) // 3):
        raise Reject(413 if value else 400)
    try:
        raw = base64.b64decode(value, validate=True)
        if len(raw) > MAX_IMAGE:
            raise Reject(413)
        if not raw.endswith(b"\xff\xd9"):
            raise Reject()
        with Image.open(io.BytesIO(raw), formats=("JPEG",)) as img:
            if img.width * img.height > MAX_PIXELS:
                raise Reject(413)
            img.load()
            pixels = img.convert("RGB")
            pixels.thumbnail((2048, 2048))
            # Only pixels survive. Do not retain EXIF, GPS, comments or appended input.
            for quality in (82, 65, 45):
                target = io.BytesIO()
                pixels.save(target, format="JPEG", quality=quality)
                if target.tell() <= MAX_IMAGE:
                    return target.getvalue()
            raise Reject(413)
    except (ValueError, binascii.Error, OSError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        raise Reject() from exc


def parse(raw):
    try:
        item = json.loads(raw.decode("utf-8"), object_pairs_hook=distinct_object)
    except (UnicodeError, ValueError, RecursionError) as exc:
        raise Reject() from exc
    if not isinstance(item, dict) or not isinstance(item.get("id"), str):
        raise Reject()
    try:
        ident = uuid.UUID(item["id"])
    except ValueError as exc:
        raise Reject() from exc
    if ident.version != 4 or str(ident) != item["id"]:
        raise Reject()
    if "release" in item and (not isinstance(item["release"], str) or
                              not re.fullmatch(r"[0-9a-fA-F]{7,40}", item["release"])):
        raise Reject()
    return item


def validate(item):
    fingerprint = hashlib.sha256(json.dumps(item, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if "kind" in item:
        required = {"id", "kind", "flow", "reason", "browser", "device", "host"}
        if (item["kind"] != "auto" or not required <= item.keys() or item.keys() - required - {"release", "elapsedMs"} or
                not all(isinstance(value, str) for key, value in item.items() if key != "elapsedMs") or
                item["flow"] not in FLOWS | {"guide"} or item["reason"] not in AUTO_REASONS or
                item["browser"] not in BROWSERS or item["device"] not in DEVICES or item["host"] not in HOSTS or
                ("elapsedMs" in item and (type(item["elapsedMs"]) != int or not 0 <= item["elapsedMs"] <= 86400000))):
            raise Reject()
        return ("automatic", (item["id"], fingerprint, item["flow"], item["reason"], item["browser"],
                              item["device"], item["host"], item.get("elapsedMs"), item.get("release")))
    required = {"id", "flow", "category", "reason"}
    if (not required <= item.keys() or item.keys() - required - {"description", "release", "screenshot"} or
            not all(isinstance(value, str) for value in item.values()) or item["flow"] not in FLOWS or
            item["category"] not in CATEGORIES or item["reason"] not in REASONS):
        raise Reject()
    desc = item.get("description", "")
    if (len(desc) > 400 or PRIVATE_TEXT.search(desc) or
            any(ord(c) < 32 and c not in "\n\r\t" or 0xD800 <= ord(c) <= 0xDFFF for c in desc)):
        raise Reject()
    if "release" in item and not re.fullmatch(r"[0-9a-fA-F]{7,40}", item["release"]):
        raise Reject()
    image = normalized_jpeg(item["screenshot"]) if "screenshot" in item else None
    return ("feedback", (item["id"], fingerprint, item["flow"], item["category"], item["reason"],
                         desc, item.get("release"), image))


class Storage:
    def __init__(self, path, max_rows=MAX_ROWS):
        self.db = sqlite3.connect(path)
        self.max_rows = max_rows
        self.db.execute("PRAGMA secure_delete=ON")
        self.db.execute("""CREATE TABLE IF NOT EXISTS feedback (
            id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, flow TEXT NOT NULL, category TEXT NOT NULL,
            reason TEXT NOT NULL, description TEXT NOT NULL, release TEXT, image BLOB, created INTEGER NOT NULL)""")
        self.db.execute("CREATE INDEX IF NOT EXISTS feedback_created ON feedback(created)")
        self.db.execute("""CREATE TABLE IF NOT EXISTS automatic (
            id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, flow TEXT NOT NULL, reason TEXT NOT NULL,
            browser TEXT NOT NULL, device TEXT NOT NULL, host TEXT NOT NULL, elapsed_ms INTEGER,
            release TEXT, created INTEGER NOT NULL)""")
        self.db.execute("CREATE INDEX IF NOT EXISTS automatic_created ON automatic(created)")
        self.purge(time.time())

    def purge(self, now):
        with self.db:
            self.db.execute("DELETE FROM feedback WHERE created <= ?", (int(now) - RETENTION,))

            self.db.execute("DELETE FROM automatic WHERE created <= ?", (int(now) - 86400,))

    def put(self, record, now):
        table, feedback = record
        assert table in ("feedback", "automatic")
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            previous = self.db.execute(f"SELECT fingerprint FROM {table} WHERE id=?", (feedback[0],)).fetchone()
            if previous:
                if previous[0] != feedback[1]:
                    raise Reject(409)
                return 204
            if self.db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] >= (self.max_rows if table == "feedback" else 5000):
                raise Reject(503)
            args = (*feedback, int(now))
            marks = ",".join("?" for _ in args)
            self.db.execute(f"INSERT INTO {table} VALUES ({marks})", args)
            return 201


class RateLimit:
    """No caller identifiers are kept on disk. Only keyed digests survive within one window."""
    def __init__(self):
        self.salt = os.urandom(32)
        self.windows = {}

    def check(self, source, auto, now):
        try:
            ip = ipaddress.ip_address(source)
        except ValueError as exc:
            raise Reject(403) from exc
        # Aggregate IPv6 clients per /64. Only nginx's overwritten header reaches this private socket.
        packed = ip.packed if ip.version == 4 else ip.packed[:8]
        key = hashlib.blake2s(packed, key=self.salt, digest_size=16).digest()
        epoch = int(now) // 300
        prev, hits = self.windows.get(auto, (epoch, {}))
        if prev != epoch:
            hits = {}
        self.windows[auto] = (epoch, hits)
        if hits.get(key, 0) >= (3 if auto else 6) or (key not in hits and len(hits) >= 4096):
            raise Reject(429)
        hits[key] = hits.get(key, 0) + 1


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def finish_status(self, status):
        self.send_response_only(status)
        if self.headers.get("Origin") == ORIGIN:
            self.send_header("Access-Control-Allow-Origin", ORIGIN)
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Vary", "Origin")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_OPTIONS(self):
        self.finish_status(404 if self.path != ROUTE else 204 if self.headers.get("Origin") == ORIGIN else 403)

    def do_POST(self):
        try:
            if self.path != ROUTE:
                raise Reject(404)
            if self.headers.get("Origin") != ORIGIN:
                raise Reject(403)
            if self.headers.get_content_type() != "application/json":
                raise Reject(415)
            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"\d{1,7}", lengths[0]):
                raise Reject(400)
            size = int(lengths[0])
            if size > MAX_BODY:
                raise Reject(413)
            body = self.rfile.read(size)
            if len(body) != size:
                raise Reject()
            item = parse(body)
            self.server.limiter.check(self.headers.get("X-DDC-Feedback-Source", ""), "kind" in item, time.monotonic())
            status = self.server.storage.put(validate(item), time.time())
        except Reject as exc:
            status = exc.status
        except (sqlite3.Error, OSError):
            status = 503
        self.finish_status(status)

    def do_GET(self):
        self.finish_status(405)


class Server(socketserver.UnixStreamServer):
    def service_actions(self):
        now = time.monotonic()
        if now >= self.next_cleanup:
            self.storage.purge(time.time())
            self.next_cleanup = now + 60

    def handle_error(self, request, client_address):
        # Never let the default handler print request content or headers.
        print("access-feedback request failed", flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    if os.getenv("LISTEN_PID") != str(os.getpid()) or os.getenv("LISTEN_FDS") != "1":
        raise SystemExit("requires one systemd Unix socket")
    server = Server("", Handler, bind_and_activate=False)
    server.socket.close()
    server.socket = socket.socket(fileno=3)
    if server.socket.family != socket.AF_UNIX:
        raise SystemExit("requires Unix socket")
    server.limiter = RateLimit()
    server.storage = Storage(Path(os.environ["STATE_DIRECTORY"]) / "reports.sqlite3")
    server.next_cleanup = time.monotonic() + 60
    server.serve_forever(poll_interval=1)
