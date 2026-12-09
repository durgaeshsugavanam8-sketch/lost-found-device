#!/usr/bin/env python3
"""Loop campus lost-and-found MVP. Python standard library only."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import sys
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parent


def load_local_env() -> None:
    """Read simple KEY=value entries without requiring python-dotenv."""
    env_file = ROOT / ".env"
    if not env_file.is_file():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
        if key and key not in os.environ:
            os.environ[key] = value


load_local_env()
DATA_DIR = ROOT / "data"
UPLOAD_DIR = DATA_DIR / "uploads"
DB_PATH = DATA_DIR / "loop.sqlite3"
HOST = os.environ.get("LOOP_HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", os.environ.get("LOOP_PORT", "8000")))
MAX_BODY = 850_000
MAX_IMAGE_BYTES = 350_000
SESSION_COOKIE = "loop_session"
SESSION_DAYS = 7
PASSWORD_ROUNDS = 310_000
REPORT_CATEGORIES = {
    "Wallets & cards",
    "Electronics",
    "Books & stationery",
    "Bottles & drinkware",
    "Clothing & accessories",
    "Keys & access cards",
    "Other",
}
STOPWORDS = set(
    "a an and are as at be been by for from had has have i in into is it its my of on or our the their this to was we with you your"
    .split()
)
SYNONYMS = {
    "backpack": "bag", "rucksack": "bag", "handbag": "bag", "purse": "wallet",
    "earphones": "earbuds", "headphones": "earbuds", "spectacles": "glasses",
    "eyeglasses": "glasses", "flask": "bottle", "thermos": "bottle",
    "sneakers": "shoes", "trainers": "shoes", "jumper": "sweater", "pullover": "sweater",
    "cellphone": "phone", "mobile": "phone", "smartphone": "phone",
}
LOCATION_ALIASES = {
    "library": "library", "commons": "commons", "cafe": "commons", "cafeteria": "commons",
    "gym": "sports", "fitness": "sports", "pool": "sports", "stadium": "sports",
    "auditorium": "arts", "theatre": "arts", "theater": "arts", "music": "arts",
    "engineering": "engineering", "science": "science", "lab": "science",
    "shuttle": "transport", "bus": "transport", "parking": "transport",
}


class APIError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


@contextmanager
def database():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=15)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA busy_timeout = 15000")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize_database() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    with database() as connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                email TEXT NOT NULL UNIQUE COLLATE NOCASE,
                display_name TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member', 'desk')),
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                csrf_token TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
            CREATE TABLE IF NOT EXISTS reports (
                id TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL REFERENCES users(id),
                type TEXT NOT NULL CHECK(type IN ('lost', 'found')),
                title TEXT NOT NULL,
                category TEXT NOT NULL,
                location TEXT NOT NULL,
                occurred_at TEXT NOT NULL,
                public_description TEXT NOT NULL,
                verification_question TEXT NOT NULL DEFAULT '',
                private_clue TEXT NOT NULL DEFAULT '',
                color_json TEXT,
                image_key TEXT,
                status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed')),
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS reports_open_idx ON reports(status, type, occurred_at);
            CREATE INDEX IF NOT EXISTS reports_owner_idx ON reports(owner_id, created_at);
            CREATE TABLE IF NOT EXISTS matches (
                id TEXT PRIMARY KEY,
                lost_report_id TEXT NOT NULL REFERENCES reports(id),
                found_report_id TEXT NOT NULL REFERENCES reports(id),
                confidence INTEGER NOT NULL CHECK(confidence BETWEEN 0 AND 100),
                signals_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'suggested' CHECK(status IN ('suggested', 'claim_submitted', 'verified', 'returned', 'dismissed', 'claim_closed')),
                question TEXT NOT NULL,
                answer TEXT,
                answer_alignment INTEGER,
                claim_attempts INTEGER NOT NULL DEFAULT 0,
                pickup_location TEXT,
                reviewed_by TEXT REFERENCES users(id),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(lost_report_id, found_report_id)
            );
            CREATE INDEX IF NOT EXISTS matches_lost_idx ON matches(lost_report_id, status);
            CREATE INDEX IF NOT EXISTS matches_found_idx ON matches(found_report_id, status);
            CREATE TABLE IF NOT EXISTS notifications (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                message TEXT NOT NULL,
                kind TEXT NOT NULL DEFAULT 'update',
                read_at TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, created_at);
            """
        )


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(value: datetime | None = None) -> str:
    return (value or now_utc()).astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_datetime(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, TypeError):
        raise APIError(400, "Enter a valid date and time.")
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()
    return parsed.astimezone(timezone.utc)


def clean_text(value: object, label: str, maximum: int, required: bool = True) -> str:
    if not isinstance(value, str):
        value = ""
    result = value.strip()
    if required and not result:
        raise APIError(400, f"{label} is required.")
    if len(result) > maximum:
        raise APIError(400, f"{label} must be {maximum} characters or fewer.")
    return result


def normalize_tokens(value: str) -> set[str]:
    tokens = re.findall(r"[a-z0-9]+", value.casefold())
    normalized = {SYNONYMS.get(token, token) for token in tokens if len(token) > 2 and token not in STOPWORDS}
    return normalized


def overlap_similarity(left: str, right: str) -> float:
    a = normalize_tokens(left)
    b = normalize_tokens(right)
    if not a or not b:
        return 0.25
    common = len(a & b)
    jaccard = common / max(1, len(a | b))
    containment = common / max(1, min(len(a), len(b)))
    return min(1.0, 0.58 * jaccard + 0.42 * containment)


def location_similarity(left: str, right: str) -> float:
    if left.casefold().strip() == right.casefold().strip():
        return 0.98
    tokens_left = normalize_tokens(left)
    tokens_right = normalize_tokens(right)
    aliases_left = {LOCATION_ALIASES[t] for t in tokens_left if t in LOCATION_ALIASES}
    aliases_right = {LOCATION_ALIASES[t] for t in tokens_right if t in LOCATION_ALIASES}
    if aliases_left & aliases_right:
        return 0.83
    if tokens_left & tokens_right:
        return 0.66
    return 0.28


def time_similarity(left: str, right: str) -> float:
    hours = abs((parse_datetime(left) - parse_datetime(right)).total_seconds()) / 3600
    if hours <= 6:
        return 0.98
    if hours <= 24:
        return 0.86
    if hours <= 48:
        return 0.72
    if hours <= 96:
        return 0.54
    if hours <= 240:
        return 0.34
    return 0.17


def image_similarity(left_json: str | None, right_json: str | None) -> float | None:
    if not left_json or not right_json:
        return None
    try:
        left = json.loads(left_json)
        right = json.loads(right_json)
        distance = sum((int(left[i]) - int(right[i])) ** 2 for i in range(3)) ** 0.5
        return max(0.0, 1.0 - distance / 441.67)
    except (ValueError, TypeError, IndexError):
        return None


def score_reports(lost: sqlite3.Row, found: sqlite3.Row) -> tuple[int, dict[str, int | None]]:
    category = 1.0 if lost["category"] == found["category"] else (0.42 if "Other" in (lost["category"], found["category"]) else 0.15)
    details = overlap_similarity(
        f"{lost['title']} {lost['public_description']}",
        f"{found['title']} {found['public_description']}",
    )
    place = location_similarity(lost["location"], found["location"])
    timing = time_similarity(lost["occurred_at"], found["occurred_at"])
    visual = image_similarity(lost["color_json"], found["color_json"])
    if visual is None:
        score = category * 0.29 + details * 0.39 + place * 0.20 + timing * 0.12
    else:
        score = category * 0.26 + details * 0.34 + place * 0.18 + timing * 0.12 + visual * 0.10
    signals = {
        "details": round((category * 0.35 + details * 0.65) * 100),
        "place": round(place * 100),
        "time": round(timing * 100),
        "visual": None if visual is None else round(visual * 100),
    }
    return round(score * 100), signals


def add_notification(connection: sqlite3.Connection, user_id: str, message: str, kind: str = "update") -> None:
    connection.execute(
        "INSERT INTO notifications(id,user_id,message,kind,created_at) VALUES(?,?,?,?,?)",
        (uuid.uuid4().hex, user_id, message[:240], kind, iso_utc()),
    )


def password_digest(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PASSWORD_ROUNDS)
    return f"pbkdf2_sha256${PASSWORD_ROUNDS}${salt.hex()}${digest.hex()}"


def password_matches(password: str, stored: str) -> bool:
    try:
        algorithm, rounds, salt_hex, digest_hex = stored.split("$", 3)
        if algorithm != "pbkdf2_sha256":
            return False
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(rounds))
        return hmac.compare_digest(digest.hex(), digest_hex)
    except (ValueError, TypeError):
        return False


def image_from_data(value: object) -> tuple[str | None, str | None]:
    if not value:
        return None, None
    if not isinstance(value, str) or not value.startswith("data:image/jpeg;base64,"):
        raise APIError(400, "Images must be submitted as a JPEG photo.")
    try:
        raw = base64.b64decode(value.split(",", 1)[1], validate=True)
    except (ValueError, base64.binascii.Error):
        raise APIError(400, "That photo could not be read.")
    if not raw or len(raw) > MAX_IMAGE_BYTES or not raw.startswith(b"\xff\xd8\xff"):
        raise APIError(400, "Choose a JPEG photo under 350 KB.")
    image_key = f"{uuid.uuid4().hex}.jpg"
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    (UPLOAD_DIR / image_key).write_bytes(raw)
    return image_key, image_key


def safe_color(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, list) or len(value) != 3:
        raise APIError(400, "The photo color information is invalid.")
    try:
        color = [max(0, min(255, int(channel))) for channel in value]
    except (ValueError, TypeError):
        raise APIError(400, "The photo color information is invalid.")
    return json.dumps(color)


def report_public(row: sqlite3.Row, connection: sqlite3.Connection) -> dict:
    match = connection.execute(
        "SELECT status FROM matches WHERE lost_report_id=? OR found_report_id=? ORDER BY created_at DESC LIMIT 1",
        (row["id"], row["id"]),
    ).fetchone()
    owner = connection.execute("SELECT display_name FROM users WHERE id=?", (row["owner_id"],)).fetchone()
    return {
        "id": row["id"],
        "type": row["type"],
        "title": row["title"],
        "category": row["category"],
        "location": row["location"],
        "occurred_at": row["occurred_at"],
        "public_description": row["public_description"],
        "reporter_name": owner["display_name"] if owner else "Campus member",
        "status": row["status"],
        "match_status": match["status"] if match else None,
        "image_url": f"/uploads/{row['image_key']}" if row["image_key"] else None,
        "created_at": row["created_at"],
    }


def get_report(connection: sqlite3.Connection, report_id: str) -> sqlite3.Row | None:
    return connection.execute("SELECT * FROM reports WHERE id=?", (report_id,)).fetchone()


def get_match(connection: sqlite3.Connection, match_id: str) -> sqlite3.Row | None:
    return connection.execute("SELECT * FROM matches WHERE id=?", (match_id,)).fetchone()


def match_public(connection: sqlite3.Connection, match: sqlite3.Row, user: sqlite3.Row) -> dict:
    lost = get_report(connection, match["lost_report_id"])
    found = get_report(connection, match["found_report_id"])
    if not lost or not found:
        return {}
    staff = user["role"] == "desk"
    can_answer = user["id"] == lost["owner_id"]
    can_review = staff or user["id"] == found["owner_id"]
    can_complete = can_review
    result = {
        "id": match["id"],
        "confidence": match["confidence"],
        "signals": json.loads(match["signals_json"]),
        "status": match["status"],
        "question": match["question"],
        "claim_attempts": match["claim_attempts"],
        "pickup_location": match["pickup_location"],
        "created_at": match["created_at"],
        "lost": report_public(lost, connection),
        "found": report_public(found, connection),
        "viewer": {"can_answer": can_answer, "can_review": can_review, "can_complete": can_complete},
    }
    if can_review and match["status"] == "claim_submitted":
        result["claim_answer"] = match["answer"]
        result["answer_alignment"] = match["answer_alignment"]
    return result


def create_matches(connection: sqlite3.Connection, report: sqlite3.Row) -> list[dict]:
    opposite_type = "found" if report["type"] == "lost" else "lost"
    candidates = connection.execute(
        "SELECT * FROM reports WHERE status='open' AND type=? AND owner_id<>? AND id<>? ORDER BY occurred_at DESC LIMIT 300",
        (opposite_type, report["owner_id"], report["id"]),
    ).fetchall()
    scored = []
    for candidate in candidates:
        lost, found = (report, candidate) if report["type"] == "lost" else (candidate, report)
        score, signals = score_reports(lost, found)
        if score >= 44:
            scored.append((score, signals, lost, found))
    scored.sort(key=lambda item: item[0], reverse=True)
    made = []
    for score, signals, lost, found in scored[:5]:
        question = found["verification_question"] or "What is one small detail that is not included in the public item description?"
        match_id = uuid.uuid4().hex
        try:
            connection.execute(
                "INSERT INTO matches(id,lost_report_id,found_report_id,confidence,signals_json,status,question,created_at,updated_at) VALUES(?,?,?,?,?,'suggested',?,?,?)",
                (match_id, lost["id"], found["id"], score, json.dumps(signals), question, iso_utc(), iso_utc()),
            )
        except sqlite3.IntegrityError:
            continue
        add_notification(connection, lost["owner_id"], f"A possible match was found for {lost['title']}. Review it and answer the private ownership question.", "match")
        add_notification(connection, found["owner_id"], f"A possible owner may have been found for your {found['title']}.", "match")
        made.append({"id": match_id, "confidence": score})
    return made


class LoopHandler(BaseHTTPRequestHandler):
    server_version = "Loop/1.0"
    sys_version = ""

    def log_message(self, _format: str, *_args: object) -> None:
        # Avoid writing request data (which could contain report details) to logs.
        return

    def _security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'")

    def _send_bytes(self, payload: bytes, content_type: str, status: int = 200, extra: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self._security_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(payload)

    def _send_json(self, data: dict, status: int = 200, extra: dict[str, str] | None = None) -> None:
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self._send_bytes(payload, "application/json; charset=utf-8", status, extra)

    def _error(self, status: int, message: str) -> None:
        self._send_json({"error": message}, status)

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise APIError(400, "Invalid request size.")
        if length < 0 or length > MAX_BODY:
            raise APIError(413, "That request is too large.")
        if length == 0:
            return {}
        if "application/json" not in self.headers.get("Content-Type", "").lower():
            raise APIError(415, "Requests must use JSON.")
        try:
            result = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise APIError(400, "The request body is not valid JSON.")
        if not isinstance(result, dict):
            raise APIError(400, "The request body must be an object.")
        return result

    def _check_origin(self) -> None:
        origin = self.headers.get("Origin")
        if origin:
            host = self.headers.get("Host", "").lower()
            origin_host = urlsplit(origin).netloc.lower()
            if not host or origin_host != host:
                raise APIError(403, "This request came from a different site.")

    def _cookie_token(self) -> str | None:
        jar = cookies.SimpleCookie()
        try:
            jar.load(self.headers.get("Cookie", ""))
            morsel = jar.get(SESSION_COOKIE)
            return morsel.value if morsel else None
        except cookies.CookieError:
            return None

    def _session(self) -> tuple[sqlite3.Row, str] | None:
        if hasattr(self, "_cached_session"):
            return self._cached_session
        token = self._cookie_token()
        if not token or len(token) > 200:
            self._cached_session = None
            return None
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        with database() as connection:
            row = connection.execute(
                "SELECT s.csrf_token,s.expires_at,u.id,u.email,u.display_name,u.role,u.created_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?",
                (token_hash,),
            ).fetchone()
            if row and parse_datetime(row["expires_at"]) > now_utc():
                self._cached_session = (row, row["csrf_token"])
            else:
                if row:
                    connection.execute("DELETE FROM sessions WHERE token_hash=?", (token_hash,))
                self._cached_session = None
        return self._cached_session

    def _require_session(self) -> tuple[sqlite3.Row, str]:
        session = self._session()
        if not session:
            raise APIError(401, "Please sign in to continue.")
        return session

    def _require_csrf(self, csrf: str) -> None:
        _user, expected = self._require_session()
        supplied = self.headers.get("X-CSRF-Token", "")
        if not supplied or not hmac.compare_digest(supplied, expected):
            raise APIError(403, "Refresh the page and try that action again.")

    def _session_cookie(self, token: str, clear: bool = False) -> str:
        parts = [f"{SESSION_COOKIE}={token}", "Path=/", "HttpOnly", "SameSite=Lax"]
        secure = self.headers.get("X-Forwarded-Proto", "").lower() == "https"
        if secure:
            parts.append("Secure")
        parts.append("Max-Age=0" if clear else f"Max-Age={SESSION_DAYS * 86400}")
        return "; ".join(parts)

    def _issue_session(self, connection: sqlite3.Connection, user_id: str) -> str:
        token = secrets.token_urlsafe(36)
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        csrf = secrets.token_urlsafe(24)
        created = now_utc()
        connection.execute("DELETE FROM sessions WHERE expires_at < ?", (iso_utc(created),))
        connection.execute(
            "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at,created_at) VALUES(?,?,?,?,?)",
            (token_hash, user_id, csrf, iso_utc(created + timedelta(days=SESSION_DAYS)), iso_utc(created)),
        )
        return token

    def _post_auth(self, route: str, body: dict) -> None:
        self._check_origin()
        email = clean_text(body.get("email"), "Email", 254).casefold()
        if not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
            raise APIError(400, "Enter a valid email address.")
        password = body.get("password") if isinstance(body.get("password"), str) else ""
        if route == "/api/register":
            display_name = clean_text(body.get("display_name"), "Name", 80)
            if len(display_name) < 2:
                raise APIError(400, "Name must be at least 2 characters.")
            if len(password) < 12:
                raise APIError(400, "Use a password with at least 12 characters.")
            signup_code = os.environ.get("LOOP_SIGNUP_INVITE_CODE", "")
            if signup_code and not hmac.compare_digest(str(body.get("invite_code", "")), signup_code):
                raise APIError(403, "A valid campus invite code is required to create an account.")
            role = "member"
            desk_code = os.environ.get("LOOP_STAFF_INVITE_CODE", "")
            supplied_desk = str(body.get("desk_invite", ""))
            if supplied_desk:
                if not desk_code or not hmac.compare_digest(supplied_desk, desk_code):
                    raise APIError(403, "That staff invite code is not valid.")
                role = "desk"
            user_id = uuid.uuid4().hex
            try:
                with database() as connection:
                    connection.execute(
                        "INSERT INTO users(id,email,display_name,password_hash,role,created_at) VALUES(?,?,?,?,?,?)",
                        (user_id, email, display_name, password_digest(password), role, iso_utc()),
                    )
                    token = self._issue_session(connection, user_id)
                    user = connection.execute("SELECT id,email,display_name,role,created_at FROM users WHERE id=?", (user_id,)).fetchone()
            except sqlite3.IntegrityError:
                raise APIError(409, "An account with that email already exists.")
            with database() as connection:
                csrf_row = connection.execute("SELECT csrf_token FROM sessions WHERE token_hash=?", (hashlib.sha256(token.encode()).hexdigest(),)).fetchone()
            csrf = csrf_row["csrf_token"]
            self._cached_session = (user, csrf)
            self._send_json({"user": dict(user), "csrf": csrf}, 201, {"Set-Cookie": self._session_cookie(token)})
            return
        if len(password) < 1:
            raise APIError(400, "Password is required.")
        with database() as connection:
            user = connection.execute("SELECT * FROM users WHERE email=? COLLATE NOCASE", (email,)).fetchone()
            if not user or not password_matches(password, user["password_hash"]):
                raise APIError(401, "Email or password is incorrect.")
            token = self._issue_session(connection, user["id"])
            clean_user = connection.execute("SELECT id,email,display_name,role,created_at FROM users WHERE id=?", (user["id"],)).fetchone()
            csrf_row = connection.execute("SELECT csrf_token FROM sessions WHERE token_hash=?", (hashlib.sha256(token.encode()).hexdigest(),)).fetchone()
        self._cached_session = (clean_user, csrf_row["csrf_token"])
        self._send_json({"user": dict(clean_user), "csrf": csrf_row["csrf_token"]}, 200, {"Set-Cookie": self._session_cookie(token)})

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        try:
            if path == "/health":
                with database() as connection:
                    connection.execute("SELECT 1").fetchone()
                self._send_json({"status": "ok"})
                return
            if path == "/api/session":
                session = self._session()
                if not session:
                    self._send_json({"user": None, "csrf": None})
                else:
                    user, csrf = session
                    public_user = {key: user[key] for key in ("id", "email", "display_name", "role", "created_at")}
                    self._send_json({"user": public_user, "csrf": csrf})
                return
            if path.startswith("/api/"):
                user, _csrf = self._require_session()
                if path == "/api/summary":
                    self._get_summary(user)
                elif path == "/api/reports":
                    self._get_reports(user)
                elif path == "/api/matches":
                    self._get_matches(user)
                elif path == "/api/notifications":
                    self._get_notifications(user)
                else:
                    raise APIError(404, "That endpoint was not found.")
                return
            if path.startswith("/uploads/"):
                self._get_upload(path)
                return
            self._get_static(path)
        except APIError as error:
            self._error(error.status, error.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            self._error(500, "The server could not complete that request.")

    def do_POST(self) -> None:
        path = urlsplit(self.path).path
        try:
            body = self._read_json()
            if path in ("/api/register", "/api/login"):
                self._post_auth(path, body)
                return
            self._check_origin()
            user, _csrf = self._require_session()
            self._require_csrf(body.get("csrf", ""))
            if path == "/api/logout":
                session = self._session()
                if session:
                    token = self._cookie_token()
                    with database() as connection:
                        connection.execute("DELETE FROM sessions WHERE token_hash=?", (hashlib.sha256(token.encode()).hexdigest(),))
                self._cached_session = None
                self._send_json({"ok": True}, extra={"Set-Cookie": self._session_cookie("", clear=True)})
            elif path == "/api/reports":
                self._post_report(user, body)
            elif path == "/api/notifications/read-all":
                with database() as connection:
                    connection.execute("UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL", (iso_utc(), user["id"]))
                self._send_json({"ok": True})
            else:
                self._post_match_action(user, path, body)
        except APIError as error:
            self._error(error.status, error.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            self._error(500, "The server could not complete that request.")

    def _get_static(self, path: str) -> None:
        files = {"/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/styles.css": "styles.css", "/favicon.svg": "favicon.svg"}
        filename = files.get(path)
        if not filename:
            self._send_json({"error": "Page not found."}, 404)
            return
        target = ROOT / "public" / filename
        if not target.is_file():
            self._send_json({"error": "Page not found."}, 404)
            return
        payload = target.read_bytes()
        content_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        charset = "; charset=utf-8" if content_type.startswith(("text/", "application/javascript", "image/svg+xml")) else ""
        self._send_bytes(payload, content_type + charset, extra={"Cache-Control": "no-cache"})

    def _get_upload(self, path: str) -> None:
        self._require_session()
        key = unquote(path.removeprefix("/uploads/"))
        if not re.fullmatch(r"[a-f0-9]{32}\.jpg", key):
            raise APIError(404, "Photo not found.")
        with database() as connection:
            found = connection.execute("SELECT 1 FROM reports WHERE image_key=?", (key,)).fetchone()
        target = UPLOAD_DIR / key
        if not found or not target.is_file():
            raise APIError(404, "Photo not found.")
        self._send_bytes(target.read_bytes(), "image/jpeg", extra={"Cache-Control": "private, max-age=300"})

    def _get_summary(self, user: sqlite3.Row) -> None:
        with database() as connection:
            open_reports = connection.execute("SELECT COUNT(*) AS n FROM reports WHERE status='open'").fetchone()["n"]
            open_matches = connection.execute("SELECT COUNT(*) AS n FROM matches WHERE status='suggested'").fetchone()["n"]
            pending_claims = connection.execute("SELECT COUNT(*) AS n FROM matches WHERE status='claim_submitted'").fetchone()["n"]
            since = iso_utc(now_utc() - timedelta(days=7))
            returned = connection.execute("SELECT COUNT(*) AS n FROM matches WHERE status='returned' AND updated_at>=?", (since,)).fetchone()["n"]
            own_reports = connection.execute("SELECT COUNT(*) AS n FROM reports WHERE owner_id=? AND status='open'", (user["id"],)).fetchone()["n"]
            unread = connection.execute("SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL", (user["id"],)).fetchone()["n"]
        self._send_json({"open_reports": open_reports, "suggested_matches": open_matches, "pending_claims": pending_claims, "returned_this_week": returned, "your_open_reports": own_reports, "unread_notifications": unread})

    def _get_reports(self, user: sqlite3.Row) -> None:
        with database() as connection:
            rows = connection.execute("SELECT * FROM reports WHERE status='open' ORDER BY created_at DESC LIMIT 300").fetchall()
            self._send_json({"reports": [report_public(row, connection) for row in rows]})

    def _get_matches(self, user: sqlite3.Row) -> None:
        with database() as connection:
            if user["role"] == "desk":
                rows = connection.execute("SELECT * FROM matches WHERE status NOT IN ('dismissed') ORDER BY CASE status WHEN 'claim_submitted' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END, confidence DESC, created_at DESC LIMIT 300").fetchall()
            else:
                rows = connection.execute(
                    "SELECT m.* FROM matches m JOIN reports l ON l.id=m.lost_report_id JOIN reports f ON f.id=m.found_report_id WHERE (l.owner_id=? OR f.owner_id=?) AND m.status<>'dismissed' ORDER BY CASE m.status WHEN 'claim_submitted' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END, m.confidence DESC, m.created_at DESC LIMIT 300",
                    (user["id"], user["id"]),
                ).fetchall()
            payload = [match_public(connection, row, user) for row in rows]
        self._send_json({"matches": payload})

    def _get_notifications(self, user: sqlite3.Row) -> None:
        with database() as connection:
            rows = connection.execute("SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 30", (user["id"],)).fetchall()
            unread = sum(1 for row in rows if row["read_at"] is None)
        self._send_json({"notifications": [dict(row) for row in rows], "unread": unread})

    def _post_report(self, user: sqlite3.Row, body: dict) -> None:
        report_type = body.get("type")
        if report_type not in ("lost", "found"):
            raise APIError(400, "Choose whether the item was lost or found.")
        title = clean_text(body.get("title"), "Item name", 80)
        category = clean_text(body.get("category"), "Category", 40)
        if category not in REPORT_CATEGORIES:
            raise APIError(400, "Choose a category from the list.")
        location = clean_text(body.get("location"), "Campus location", 100)
        public_description = clean_text(body.get("public_description"), "Public description", 600)
        if len(public_description) < 10:
            raise APIError(400, "Add a few more details to the public description.")
        occurred = parse_datetime(clean_text(body.get("occurred_at"), "Date and time", 40))
        if occurred > now_utc() + timedelta(minutes=15) or occurred < now_utc() - timedelta(days=365):
            raise APIError(400, "Choose a date within the last year and not in the future.")
        if report_type == "found":
            question = clean_text(body.get("verification_question"), "Ownership question", 240)
            private_clue = clean_text(body.get("private_clue"), "Private answer clue", 300)
            if len(private_clue) < 3:
                raise APIError(400, "Add a private identifying detail for the owner to answer.")
        else:
            question = "What is one identifying detail that is not in the public description? Please do not share passwords, full ID numbers, or payment information."
            private_clue = ""
        color_json = safe_color(body.get("color"))
        image_key, _ = image_from_data(body.get("image_data"))
        report_id = uuid.uuid4().hex
        created = iso_utc()
        with database() as connection:
            connection.execute(
                "INSERT INTO reports(id,owner_id,type,title,category,location,occurred_at,public_description,verification_question,private_clue,color_json,image_key,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'open',?)",
                (report_id, user["id"], report_type, title, category, location, iso_utc(occurred), public_description, question, private_clue, color_json, image_key, created),
            )
            report = get_report(connection, report_id)
            suggestions = create_matches(connection, report)
        message = f"Report saved. Loop found {len(suggestions)} possible match{'es' if len(suggestions) != 1 else ''} to review." if suggestions else "Report saved. Loop will keep looking as new items are added."
        self._send_json({"report_id": report_id, "suggestions": suggestions, "message": message}, 201)

    def _post_match_action(self, user: sqlite3.Row, path: str, body: dict) -> None:
        match_route = re.fullmatch(r"/api/matches/([a-f0-9]{32})/(claim|review|complete|dismiss)", path)
        if not match_route:
            raise APIError(404, "That endpoint was not found.")
        match_id, action = match_route.groups()
        with database() as connection:
            match = get_match(connection, match_id)
            if not match:
                raise APIError(404, "Match not found.")
            lost = get_report(connection, match["lost_report_id"])
            found = get_report(connection, match["found_report_id"])
            staff = user["role"] == "desk"
            if user["id"] not in (lost["owner_id"], found["owner_id"]) and not staff:
                raise APIError(403, "You are not part of this recovery.")
            if action == "claim":
                if user["id"] != lost["owner_id"]:
                    raise APIError(403, "Only the person who reported the lost item can answer this question.")
                if lost["status"] != "open" or found["status"] != "open":
                    raise APIError(409, "One of these reports has already been closed.")
                if match["status"] not in ("suggested",):
                    raise APIError(409, "This match is not accepting an ownership answer.")
                if match["claim_attempts"] >= 3:
                    raise APIError(429, "This match has reached its verification attempt limit.")
                answer = clean_text(body.get("answer"), "Ownership answer", 300)
                if len(answer) < 3:
                    raise APIError(400, "Add a little more detail to the ownership answer.")
                alignment = round(overlap_similarity(answer, found["private_clue"]) * 100)
                connection.execute("UPDATE matches SET status='claim_submitted',answer=?,answer_alignment=?,claim_attempts=claim_attempts+1,updated_at=? WHERE id=?", (answer, alignment, iso_utc(), match_id))
                add_notification(connection, found["owner_id"], f"A claimant answered the ownership question for {found['title']}. Review their answer privately.", "claim")
                add_notification(connection, lost["owner_id"], f"Your ownership answer for {lost['title']} was sent for review.", "claim")
                self._send_json({"ok": True, "message": "Answer submitted for the item holder to review."})
                return
            if action == "review":
                if not staff and user["id"] != found["owner_id"]:
                    raise APIError(403, "Only the person who reported the found item or a campus desk helper can review this answer.")
                if match["status"] != "claim_submitted":
                    raise APIError(409, "There is no ownership answer waiting for review.")
                decision = body.get("decision")
                if decision not in ("accept", "reject"):
                    raise APIError(400, "Choose whether the answer checks out.")
                if decision == "accept":
                    if lost["status"] != "open" or found["status"] != "open":
                        raise APIError(409, "One of these reports has already been closed.")
                    pickup = clean_text(body.get("pickup_location"), "Staffed pickup location", 120)
                    connection.execute("UPDATE matches SET status='verified',pickup_location=?,reviewed_by=?,updated_at=? WHERE id=?", (pickup, user["id"], iso_utc(), match_id))
                    add_notification(connection, lost["owner_id"], f"Your claim for {lost['title']} was verified. Pickup is at {pickup}.", "verified")
                    add_notification(connection, found["owner_id"], f"The owner of {found['title']} was verified. Coordinate the staffed pickup.", "verified")
                    self._send_json({"ok": True, "message": "Owner verified. The pickup is ready to coordinate."})
                else:
                    next_status = "claim_closed" if match["claim_attempts"] >= 3 else "suggested"
                    connection.execute("UPDATE matches SET status=?,answer=NULL,answer_alignment=NULL,reviewed_by=?,updated_at=? WHERE id=?", (next_status, user["id"], iso_utc(), match_id))
                    add_notification(connection, lost["owner_id"], "That detail did not confirm the item. You may submit another private detail." if next_status == "suggested" else "The ownership check is closed. Please contact a campus desk helper.", "claim")
                    self._send_json({"ok": True, "message": "Review saved. The expected private detail was not shown."})
                return
            if action == "complete":
                if not staff and user["id"] != found["owner_id"]:
                    raise APIError(403, "Only the item holder or a campus desk helper can complete the handoff.")
                if match["status"] != "verified":
                    raise APIError(409, "Verify the owner before marking an item returned.")
                connection.execute("UPDATE matches SET status='returned',updated_at=? WHERE id=?", (iso_utc(), match_id))
                connection.execute("UPDATE reports SET status='closed' WHERE id IN (?,?)", (lost["id"], found["id"]))
                connection.execute("UPDATE matches SET status='dismissed',updated_at=? WHERE id<>? AND (lost_report_id IN (?,?) OR found_report_id IN (?,?)) AND status NOT IN ('returned','dismissed')", (iso_utc(), match_id, lost["id"], found["id"], lost["id"], found["id"]))
                add_notification(connection, lost["owner_id"], f"{lost['title']} was marked as returned. We hope it is back where it belongs.", "returned")
                add_notification(connection, found["owner_id"], f"The handoff for {found['title']} was recorded as complete.", "returned")
                self._send_json({"ok": True, "message": "Handoff recorded. Thanks for helping it find its way home."})
                return
            if action == "dismiss":
                if match["status"] in ("verified", "returned"):
                    raise APIError(409, "A verified recovery cannot be dismissed.")
                connection.execute("UPDATE matches SET status='dismissed',updated_at=? WHERE id=?", (iso_utc(), match_id))
                add_notification(connection, found["owner_id"], "A suggested match was dismissed.", "update")
                if lost["owner_id"] != user["id"]:
                    add_notification(connection, lost["owner_id"], "A suggested match was dismissed.", "update")
                self._send_json({"ok": True, "message": "Suggestion removed."})


def main() -> None:
    initialize_database()
    server = ThreadingHTTPServer((HOST, PORT), LoopHandler)
    server.daemon_threads = True
    print(f"Loop is running at http://{HOST}:{PORT}")
    print(f"Database: {DB_PATH}")
    print("Press Ctrl+C to stop the server.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Loop…")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
