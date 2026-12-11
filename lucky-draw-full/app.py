#!/usr/bin/env python3
"""
New Year Lucky Draw System (ระบบสุ่มจับรางวัลปีใหม่)
Full-stack Web Application: Backend + SQLite Database + Image Processing + Excel/CSV/Google Sheets Import
"""

import csv
import datetime
import io
import base64
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
import urllib.error
import urllib.parse
import urllib.request
import uuid
from email.parser import BytesParser
from email.policy import default as email_default
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import openpyxl
from openpyxl.styles import Alignment, Font, PatternFill
from PIL import Image, ImageOps

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
UPLOAD_DIR = BASE_DIR / "uploads"
AVATAR_DIR = UPLOAD_DIR / "avatars"
PRIZE_IMG_DIR = UPLOAD_DIR / "prizes"
BRAND_DIR = UPLOAD_DIR / "branding"
STATIC_DIR = BASE_DIR / "static"
DB_PATH = DATA_DIR / "lucky_draw.db"

for d in (DATA_DIR, AVATAR_DIR, PRIZE_IMG_DIR, BRAND_DIR, STATIC_DIR):
    d.mkdir(parents=True, exist_ok=True)

DRAW_LOCK = threading.Lock()

REMOTE_LOCK = threading.Lock()
REMOTE_STATE = {
    "version": 1,
    "status": "idle",          # idle | ready | spinning | announced
    "prize_id": None,
    "prize": None,
    "draw_count": 1,
    "spin_candidates": [],
    "winners": [],
    "prize_status": None,
    "spin_id": 0,
    "spin_started_at": 0.0,
    "data_rev": 0,             # bumped whenever back office changes winners/prizes
    "remote_last_seen": 0.0,
    "updated_at": 0.0,
}


def get_remote_snapshot() -> dict:
    now = time.time()
    with REMOTE_LOCK:
        snap = dict(REMOTE_STATE)
    snap["remote_connected"] = (now - snap.get("remote_last_seen", 0.0)) <= 8.0
    return snap

def bump_data_rev() -> None:
    """Tell every connected screen (projector / phone) that winners or prizes changed in the back office."""
    with REMOTE_LOCK:
        REMOTE_STATE["data_rev"] = REMOTE_STATE.get("data_rev", 0) + 1
        REMOTE_STATE["version"] += 1
        REMOTE_STATE["updated_at"] = time.time()


def refresh_remote_prize_snapshot() -> None:
    """Re-read the prize currently shown on projector/phone so quota numbers are never stale."""
    with REMOTE_LOCK:
        pid = REMOTE_STATE.get("prize_id")
    if not pid:
        return
    conn = get_db_connection()
    try:
        pr = conn.execute("SELECT * FROM prizes WHERE id = ?", (pid,)).fetchone()
        if not pr:
            with REMOTE_LOCK:
                REMOTE_STATE.update({"status": "idle", "prize_id": None, "prize": None,
                                     "winners": [], "spin_candidates": [], "prize_status": None})
            return
        won_cnt = conn.execute(
            "SELECT COUNT(*) FROM winners WHERE prize_id = ? AND COALESCE(status, 'won') = 'won'", (pid,)
        ).fetchone()[0]
        elig = get_eligible_participants(conn, pid, pr["prize_type"])
        remaining = max(0, pr["quantity"] - won_cnt)
        with REMOTE_LOCK:
            if REMOTE_STATE.get("status") in ("ready", "idle"):
                REMOTE_STATE["prize"] = {
                    "id": pr["id"], "name": pr["name"], "prize_type": pr["prize_type"],
                    "quantity": pr["quantity"], "won_count": won_cnt, "remaining_count": remaining,
                    "eligible_count": len(elig), "image_path": pr["image_path"] or "",
                }
                REMOTE_STATE["draw_count"] = max(1, min(REMOTE_STATE.get("draw_count") or 1, remaining or 1))
    finally:
        conn.close()


ALLOWED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}

DEFAULT_SETTINGS = {
    "event_name": "งานเลี้ยงสังสรรค์ปีใหม่ ประจำปี 2569",
    "org_name": "องค์กรของคุณ (Your Organization)",
    "org_logo": "",
    "bg_image": "",
    "theme_color": "light-modern",
    "sound_enabled": True,
    "display_duration": 4,
    "animation_speed": "normal",
    "fireworks_enabled": True,
    "confetti_enabled": True,
    "show_photos": True,
    "display_columns": [],
}


def now_iso() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def get_db_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), timeout=30.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


def init_db() -> None:
    conn = get_db_connection()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS participants (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                employee_id TEXT DEFAULT '',
                full_name TEXT NOT NULL,
                position TEXT DEFAULT '',
                department TEXT DEFAULT '',
                photo_path TEXT DEFAULT '',
                extra_data TEXT DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_emp_id
            ON participants(employee_id)
            WHERE employee_id IS NOT NULL AND TRIM(employee_id) != '';

            CREATE TABLE IF NOT EXISTS prizes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                prize_type TEXT NOT NULL CHECK(prize_type IN ('normal', 'grand')),
                quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity >= 1),
                initial_quantity INTEGER,
                image_path TEXT DEFAULT '',
                sort_order INTEGER DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS winners (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                prize_id INTEGER NOT NULL,
                participant_id INTEGER NOT NULL,
                prize_name TEXT NOT NULL,
                prize_type TEXT NOT NULL,
                employee_id TEXT DEFAULT '',
                full_name TEXT NOT NULL,
                position TEXT DEFAULT '',
                department TEXT DEFAULT '',
                photo_path TEXT DEFAULT '',
                extra_data TEXT DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'won',
                won_at TEXT NOT NULL,
                FOREIGN KEY (prize_id) REFERENCES prizes(id) ON DELETE CASCADE,
                FOREIGN KEY (participant_id) REFERENCES participants(id) ON DELETE CASCADE,
                UNIQUE(prize_id, participant_id),
                UNIQUE(participant_id)
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """
        )
        for k, v in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)",
                (k, json.dumps(v, ensure_ascii=False)),
            )
        try:
            conn.execute("ALTER TABLE winners ADD COLUMN status TEXT NOT NULL DEFAULT 'won'")
        except sqlite3.OperationalError:
            pass
        try:
            # pending = not yet handled, received = prize handed over, not_received = did not come to collect
            conn.execute("ALTER TABLE winners ADD COLUMN claim_status TEXT NOT NULL DEFAULT 'pending'")
        except sqlite3.OperationalError:
            pass
        try:
            conn.execute("ALTER TABLE prizes ADD COLUMN initial_quantity INTEGER")
        except sqlite3.OperationalError:
            pass
        conn.execute("UPDATE prizes SET initial_quantity = quantity WHERE initial_quantity IS NULL")
        deduplicate_participants_in_db(conn)
    finally:
        conn.close()


def get_all_settings(conn: sqlite3.Connection) -> dict:
    rows = conn.execute("SELECT key, value FROM settings").fetchall()
    result = dict(DEFAULT_SETTINGS)
    for r in rows:
        try:
            result[r["key"]] = json.loads(r["value"])
        except Exception:
            result[r["key"]] = r["value"]
    return result


def save_resized_image(raw_bytes: bytes, category: str = "avatars", max_size: tuple = (600, 600)) -> str:
    """Validate, auto-resize, and store image locally so it persists across refreshes."""
    if category == "prizes":
        target_dir = PRIZE_IMG_DIR
        max_size = (800, 800)
    elif category == "branding":
        target_dir = BRAND_DIR
        max_size = (1280, 1280)
    else:
        target_dir = AVATAR_DIR
        max_size = (600, 600)

    img = Image.open(io.BytesIO(raw_bytes))
    img = ImageOps.exif_transpose(img)
    fmt = (img.format or "PNG").upper()
    if fmt not in ("JPEG", "JPG", "PNG", "WEBP"):
        fmt = "PNG"

    img.thumbnail(max_size, Image.Resampling.LANCZOS)

    ext = ".jpg" if fmt in ("JPEG", "JPG") else (".webp" if fmt == "WEBP" else ".png")
    filename = f"{uuid.uuid4().hex}{ext}"
    out_path = target_dir / filename

    if ext == ".jpg":
        if img.mode in ("RGBA", "LA", "P"):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            if img.mode == "P":
                img = img.convert("RGBA")
            bg.paste(img, mask=img.split()[-1] if "A" in img.mode else None)
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")
        img.save(out_path, format="JPEG", quality=88, optimize=True)
    elif ext == ".webp":
        img.save(out_path, format="WEBP", quality=88)
    else:
        img.save(out_path, format="PNG", optimize=True)

    return f"/uploads/{category}/{filename}"


def extract_gdrive_file_id(url: str) -> str:
    """Extract Google Drive file ID from /file/d/, open?id=, uc?id=, or thumbnail?id= URLs."""
    u = (url or "").strip()
    if not u or "drive.google.com" not in u:
        return ""
    for pat in (
        r"/file/d/([a-zA-Z0-9_-]+)",
        r"[?&]id=([a-zA-Z0-9_-]+)",
    ):
        m = re.search(pat, u)
        if m:
            return m.group(1)
    return ""


def normalize_image_url(url: str) -> str:
    """Convert Google Drive viewer/share links into direct image URLs usable by browsers."""
    u = (url or "").strip()
    if not u:
        return ""
    fid = extract_gdrive_file_id(u)
    if fid:
        return f"https://drive.google.com/thumbnail?id={fid}&sz=w1000"
    return u


def download_and_save_image(url: str, category: str = "avatars") -> str:
    """Download image from URL and store locally."""
    url = (url or "").strip()
    if not url:
        return ""
    if url.startswith("/uploads/"):
        return url

    fid = extract_gdrive_file_id(url)
    candidates = (
        [
            f"https://drive.google.com/thumbnail?id={fid}&sz=w1000",
            f"https://lh3.googleusercontent.com/d/{fid}=w1000",
            f"https://drive.google.com/uc?export=download&id={fid}",
        ]
        if fid
        else [url]
    )

    last_err = None
    for cand in candidates:
        try:
            req = urllib.request.Request(
                cand,
                headers={
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    "Accept": "image/*,*/*;q=0.8",
                },
            )
            with urllib.request.urlopen(req, timeout=6) as resp:
                data = resp.read(10 * 1024 * 1024)
            return save_resized_image(data, category=category)
        except Exception as exc:
            last_err = exc
    raise last_err or ValueError("ไม่สามารถโหลดรูปภาพได้")


from html.parser import HTMLParser

class _WaffleTableParser(HTMLParser):
    """Extract rows from Google Sheets htmlview <table class='waffle'> (tbody td cells only)."""
    def __init__(self):
        super().__init__()
        self.in_tbody = False
        self.in_tr = False
        self.in_td = False
        self.rows = []
        self.cur_row = []
        self.cur_cell = []

    def handle_starttag(self, tag, attrs):
        if tag == "tbody":
            self.in_tbody = True
        elif self.in_tbody and tag == "tr":
            self.in_tr = True
            self.cur_row = []
        elif self.in_tr and tag == "td":
            self.in_td = True
            self.cur_cell = []

    def handle_endtag(self, tag):
        if tag == "td" and self.in_td:
            self.in_td = False
            self.cur_row.append("".join(self.cur_cell).strip())
        elif tag == "tr" and self.in_tr:
            self.in_tr = False
            if any(self.cur_row):
                self.rows.append(self.cur_row)
        elif tag == "tbody":
            self.in_tbody = False

    def handle_data(self, data):
        if self.in_td:
            self.cur_cell.append(data)


def parse_google_sheets_url(url: str) -> list[str]:
    """Return candidate URLs to fetch Google Sheets (supports Viewer-only, Editor, and Publish-to-web)."""
    url = url.strip()
    gid_match = re.search(r"[#&?]gid=([0-9]+)", url)
    gid = gid_match.group(1) if gid_match else "0"

    pub_match = re.search(r"/spreadsheets/d/e/([a-zA-Z0-9-_]+)", url)
    if pub_match:
        pub_id = pub_match.group(1)
        return [
            f"https://docs.google.com/spreadsheets/d/e/{pub_id}/pub?output=csv&gid={gid}&single=true",
            f"https://docs.google.com/spreadsheets/d/e/{pub_id}/pub?output=csv",
        ]

    m = re.search(r"/spreadsheets/d/([a-zA-Z0-9-_]+)", url)
    if not m:
        raise ValueError("ลิงก์ Google Sheets ไม่ถูกต้อง กรุณาตรวจสอบ URL")
    sheet_id = m.group(1)
    ts_bust = int(time.time())
    return [
        f"https://docs.google.com/spreadsheets/d/{sheet_id}/export?format=csv&gid={gid}&_t={ts_bust}",
        f"https://docs.google.com/spreadsheets/d/{sheet_id}/gviz/tq?tqx=out:csv&gid={gid}&_t={ts_bust}",
        f"https://docs.google.com/spreadsheets/d/{sheet_id}/pub?output=csv&gid={gid}&_t={ts_bust}",
        f"https://docs.google.com/spreadsheets/d/{sheet_id}/htmlview?gid={gid}",
    ]


def fetch_google_sheets_tabular(gs_url: str) -> tuple[list[str], list[dict]]:
    """Fetch Google Sheets using multiple endpoints so both Viewer-only and Editor links work."""
    candidates = parse_google_sheets_url(gs_url)
    saw_login_or_denied = False

    for target_url in candidates:
        try:
            req = urllib.request.Request(
                target_url,
                headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                final_url = resp.geturl() or ""
                raw_bytes = resp.read()
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                saw_login_or_denied = True
            continue
        except Exception:
            continue

        if "accounts.google.com" in final_url:
            saw_login_or_denied = True
            continue

        if "htmlview" in target_url:
            html_text = raw_bytes.decode("utf-8", errors="replace")
            parser = _WaffleTableParser()
            parser.feed(html_text)
            all_rows = parser.rows
            if len(all_rows) >= 2:
                headers = [h.strip() if h.strip() else f"Column_{idx + 1}" for idx, h in enumerate(all_rows[0])]
                records = []
                for r in all_rows[1:]:
                    rec = {h: (r[idx].strip() if idx < len(r) else "") for idx, h in enumerate(headers)}
                    records.append(rec)
                non_empty_headers = [
                    h for h in headers
                    if not (re.match(r"^Column_\d+$", h) and all(not rec.get(h, "") for rec in records))
                ]
                if len(non_empty_headers) < len(headers):
                    records = [{h: rec.get(h, "") for h in non_empty_headers} for rec in records]
                    headers = non_empty_headers
                if headers:
                    return headers, records
        else:
            head_sample = raw_bytes[:300].decode("utf-8", errors="ignore").lstrip().lower()
            if head_sample.startswith("<!doctype") or head_sample.startswith("<html"):
                saw_login_or_denied = True
                continue
            headers, records = parse_tabular_bytes(raw_bytes, "sheet.csv")
            if headers:
                return headers, records

    if saw_login_or_denied:
        raise ValueError(
            "ดึงข้อมูลไม่ได้: กรุณาตั้งค่าแชร์ Google Sheets เป็น 'ทุกคนที่มีลิงก์ (ดูอย่างเดียว / Viewer ก็ใช้ได้)' "
            "หรือใช้เมนู ไฟล์ → แชร์ → เผยแพร่ทางเว็บ (Publish to web)"
        )
    raise ValueError("ไม่พบข้อมูลใน Google Sheets หรือไม่สามารถเชื่อมต่อชีตได้")


SYNC_LOCK = threading.Lock()


def sync_google_sheets_once(gs_url: str, mapping: dict | None = None) -> dict:
    """Fetch Google Sheets and insert only new participants without duplicating existing ones."""
    with SYNC_LOCK:
        headers, records = fetch_google_sheets_tabular(gs_url)
        if not headers:
            return {"inserted": 0, "total_rows": 0}
        if not mapping or not mapping.get("full_name"):
            mapping = auto_guess_mapping(headers)

        col_name = mapping.get("full_name", "")
        col_emp = mapping.get("employee_id", "")
        col_pos = mapping.get("position", "")
        col_dept = mapping.get("department", "")
        col_photo = mapping.get("photo_url", "")

        if not col_name or col_name not in headers:
            col_name = headers[0]

        conn = get_db_connection()
        ts = now_iso()
        inserted = 0
        try:
            existing_emps = {
                r["employee_id"] for r in conn.execute("SELECT employee_id FROM participants WHERE employee_id != ''").fetchall()
            }
            existing_names = {
                r["full_name"].strip().lower() for r in conn.execute("SELECT full_name FROM participants").fetchall()
            }
            conn.execute("BEGIN IMMEDIATE")
            for rec in records:
                full_name = str(rec.get(col_name, "")).strip()
                if not full_name:
                    continue
                emp_id = str(rec.get(col_emp, "")).strip() if col_emp else ""
                if (emp_id and emp_id in existing_emps) or (full_name.lower() in existing_names):
                    continue

                pos = str(rec.get(col_pos, "")).strip() if col_pos else ""
                dept = str(rec.get(col_dept, "")).strip() if col_dept else ""
                photo_url = str(rec.get(col_photo, "")).strip() if col_photo else ""
                local_photo = ""
                if photo_url:
                    try:
                        local_photo = download_and_save_image(photo_url, category="avatars")
                    except Exception:
                        local_photo = normalize_image_url(photo_url) if photo_url.startswith(("http://", "https://")) else ""

                conn.execute(
                    """
                    INSERT INTO participants (employee_id, full_name, position, department, photo_path, extra_data, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (emp_id, full_name, pos, dept, local_photo, json.dumps(rec, ensure_ascii=False), ts, ts),
                )
                if emp_id:
                    existing_emps.add(emp_id)
                existing_names.add(full_name.lower())
                inserted += 1

            for k, v in (
                ("gs_sync_last_at", ts),
                ("gs_sync_last_inserted", str(inserted)),
                ("gs_sync_last_error", ""),
            ):
                conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (k, json.dumps(v)))
            deduplicate_participants_in_db(conn)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()
        return {"inserted": inserted, "total_rows": len(records), "last_at": ts}


def _gs_autosync_worker() -> None:
    """Background daemon loop that periodically syncs Google Sheets when enabled."""
    last_check = 0.0
    while True:
        time.sleep(2)
        try:
            conn = get_db_connection()
            try:
                s = get_all_settings(conn)
            finally:
                conn.close()
            enabled = s.get("gs_sync_enabled") in (True, "true", "1")
            gs_url = (s.get("gs_sync_url") or "").strip()
            interval = max(5, int(s.get("gs_sync_interval_sec") or 15))
            if not enabled or not gs_url:
                continue
            if time.time() - last_check < interval:
                continue
            last_check = time.time()
            mapping = s.get("gs_sync_mapping") if isinstance(s.get("gs_sync_mapping"), dict) else None
            sync_google_sheets_once(gs_url, mapping)
        except Exception as e:
            try:
                conn = get_db_connection()
                conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", ("gs_sync_last_error", json.dumps(str(e))))
                conn.commit()
                conn.close()
            except Exception:
                pass


def parse_tabular_bytes(raw_bytes: bytes, filename: str = "") -> tuple[list[str], list[dict]]:
    """Parse .xlsx or .csv bytes into (headers, list_of_row_dicts)."""
    ext = Path(filename).suffix.lower()
    if ext == ".xlsx":
        wb = openpyxl.load_workbook(io.BytesIO(raw_bytes), data_only=True)
        ws = wb.active
        rows_iter = ws.iter_rows(values_only=True)
        raw_headers = None
        for r in rows_iter:
            if r is not None and any(c is not None and str(c).strip() != "" for c in r):
                raw_headers = r
                break
        if raw_headers is None:
            return [], []
        headers = [
            str(h).strip() if h is not None and str(h).strip() else f"Column_{idx + 1}"
            for idx, h in enumerate(raw_headers)
        ]
        seen = {}
        unique_headers = []
        for h in headers:
            if h in seen:
                seen[h] += 1
                unique_headers.append(f"{h}_{seen[h]}")
            else:
                seen[h] = 0
                unique_headers.append(h)
        headers = unique_headers

        records = []
        for row in rows_iter:
            if row is None or all(cell is None or str(cell).strip() == "" for cell in row):
                continue
            rec = {}
            for idx, h in enumerate(headers):
                val = row[idx] if idx < len(row) else ""
                rec[h] = "" if val is None else str(val).strip()
            records.append(rec)
        # Drop auto-generated Column_N columns that are completely empty across all rows
        non_empty_headers = [
            h for h in headers
            if not (re.match(r"^Column_\d+$", h) and all(not rec.get(h, "") for rec in records))
        ]
        if len(non_empty_headers) < len(headers):
            records = [{h: rec.get(h, "") for h in non_empty_headers} for rec in records]
            headers = non_empty_headers
        return headers, records
    else:
        text = None
        for enc in ("utf-8-sig", "utf-8", "cp874", "tis-620", "latin-1"):
            try:
                text = raw_bytes.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            raise ValueError("ไม่สามารถอ่านไฟล์ CSV ได้ กรุณาบันทึกเป็น UTF-8")
        reader = csv.reader(io.StringIO(text))
        all_rows = [r for r in reader if any(c.strip() for c in r)]
        if not all_rows:
            return [], []
        headers = [h.strip() if h.strip() else f"Column_{idx + 1}" for idx, h in enumerate(all_rows[0])]
        records = []
        for r in all_rows[1:]:
            rec = {}
            for idx, h in enumerate(headers):
                rec[h] = r[idx].strip() if idx < len(r) else ""
            records.append(rec)
        non_empty_headers = [
            h for h in headers
            if not (re.match(r"^Column_\d+$", h) and all(not rec.get(h, "") for rec in records))
        ]
        if len(non_empty_headers) < len(headers):
            records = [{h: rec.get(h, "") for h in non_empty_headers} for rec in records]
            headers = non_empty_headers
        return headers, records


def auto_guess_mapping(headers: list[str]) -> dict:
    """Guess standard fields from column headers (Thai & English)."""
    mapping = {
        "full_name": "",
        "position": "",
        "department": "",
        "employee_id": "",
        "photo_url": "",
    }
    patterns = {
        "employee_id": [r"รหัส", r"emp", r"employee.?id", r"staff.?id", r"code", r"^id$"],
        "full_name": [r"ชื่อ", r"name", r"full.?name", r"พนักงาน"],
        "position": [r"ตำแหน่ง", r"position", r"title", r"role", r"job"],
        "department": [r"แผนก", r"ฝ่าย", r"ส่วน", r"สังกัด", r"dept", r"department", r"division", r"team"],
        "photo_url": [r"รูป", r"ภาพ", r"photo", r"image", r"avatar", r"img", r"url", r"pic"],
    }
    used = set()
    for field, pats in patterns.items():
        for h in headers:
            if h in used:
                continue
            hl = h.lower()
            if any(re.search(p, hl) for p in pats):
                mapping[field] = h
                used.add(h)
                break
    return mapping


def parse_multipart(content_type: str, body: bytes) -> tuple[dict, dict]:
    """Parse multipart/form-data using Python stdlib email.parser."""
    header_bytes = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = BytesParser(policy=email_default).parsebytes(header_bytes + body)
    fields = {}
    files = {}
    if msg.is_multipart():
        for part in msg.iter_parts():
            disp = part.get("Content-Disposition", "")
            if not disp:
                continue
            name = part.get_param("name", header="Content-Disposition")
            filename = part.get_param("filename", header="Content-Disposition")
            payload = part.get_payload(decode=True) or b""
            if filename is not None:
                files[name] = {"filename": filename, "data": payload}
            elif name is not None:
                fields[name] = payload.decode("utf-8", errors="replace")
    return fields, files


def row_to_participant(r: sqlite3.Row) -> dict:
    try:
        extra = json.loads(r["extra_data"] or "{}")
    except Exception:
        extra = {}
    return {
        "id": r["id"],
        "employee_id": r["employee_id"] or "",
        "full_name": r["full_name"],
        "position": r["position"] or "",
        "department": r["department"] or "",
        "photo_path": r["photo_path"] or "",
        "extra_data": extra,
        "created_at": r["created_at"],
        "updated_at": r["updated_at"],
    }


def deduplicate_participants_in_db(conn: sqlite3.Connection) -> int:
    """Automatically remove duplicate participants (matching normalized full_name or employee_id), preserving winners and earliest rows."""
    won_ids = {r["participant_id"] for r in conn.execute("SELECT participant_id FROM winners").fetchall()}
    rows = conn.execute("SELECT id, employee_id, full_name FROM participants ORDER BY id ASC").fetchall()
    seen_names = set()
    seen_emps = set()
    to_delete = []
    ordered = sorted(rows, key=lambda r: (0 if r["id"] in won_ids else 1, r["id"]))
    for r in ordered:
        nm = (r["full_name"] or "").strip().lower()
        em = (r["employee_id"] or "").strip()
        is_dup = (nm and nm in seen_names) or (em and em in seen_emps)
        if is_dup and r["id"] not in won_ids:
            to_delete.append(r["id"])
        else:
            if nm:
                seen_names.add(nm)
            if em:
                seen_emps.add(em)
    if to_delete:
        conn.execute(
            f"DELETE FROM participants WHERE id IN ({','.join('?' for _ in to_delete)})",
            to_delete,
        )
    return len(to_delete)


def get_eligible_participants(conn: sqlite3.Connection, prize_id: int, prize_type: str) -> list[dict]:
    """
    Core eligibility rule:
    - Any participant who has already won ANY prize (matched by ID or normalized full_name) cannot win again.
    - Deduplicates eligible pool by normalized full_name so duplicate rows can never win twice in the same batch.
    """
    won_names = {
        (r["full_name"] or "").strip().lower()
        for r in conn.execute("SELECT full_name FROM winners").fetchall()
        if (r["full_name"] or "").strip()
    }
    rows = conn.execute(
        """
        SELECT p.* FROM participants p
        WHERE NOT EXISTS (
            SELECT 1 FROM winners w WHERE w.participant_id = p.id
        )
        ORDER BY p.id ASC
        """
    ).fetchall()
    seen_names = set()
    result = []
    for r in rows:
        norm_name = (r["full_name"] or "").strip().lower()
        if norm_name in won_names or norm_name in seen_names:
            continue
        if norm_name:
            seen_names.add(norm_name)
        result.append(row_to_participant(r))
    return result


class LuckyDrawHandler(BaseHTTPRequestHandler):
    server_version = "NewYearLuckyDraw/1.0"

    def log_message(self, format, *args):
        pass

    def _send_json(self, data: dict | list, status: int = 200) -> None:
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def _send_bytes(self, data: bytes, content_type: str, filename: str = "") -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if filename:
            encoded_name = urllib.parse.quote(filename)
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{encoded_name}")
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", 0))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _read_raw_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", 0))
        return self.rfile.read(length) if length > 0 else b""

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        try:
            if path in ("/", "/index.html", "/remote"):
                file_path = STATIC_DIR / "index.html"
                return self._send_bytes(file_path.read_bytes(), "text/html; charset=utf-8")
            if path.startswith("/static/"):
                rel = path[len("/static/"):].lstrip("/")
                file_path = (STATIC_DIR / rel).resolve()
                if not str(file_path).startswith(str(STATIC_DIR.resolve())) or not file_path.is_file():
                    return self.send_error(HTTPStatus.NOT_FOUND)
                ctype, _ = mimetypes.guess_type(str(file_path))
                return self._send_bytes(file_path.read_bytes(), ctype or "application/octet-stream")
            if path.startswith("/uploads/"):
                rel = path[len("/uploads/"):].lstrip("/")
                file_path = (UPLOAD_DIR / rel).resolve()
                if not str(file_path).startswith(str(UPLOAD_DIR.resolve())) or not file_path.is_file():
                    return self.send_error(HTTPStatus.NOT_FOUND)
                ctype, _ = mimetypes.guess_type(str(file_path))
                return self._send_bytes(file_path.read_bytes(), ctype or "application/octet-stream")

            if path == "/api/health":
                return self._send_json({"ok": True, "time": now_iso()})

            if path == "/api/remote/state":
                return self._send_json(get_remote_snapshot())

            if path == "/api/remote/stream":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()
                last_ver = -1
                last_conn = None
                last_ping = time.time()
                try:
                    while True:
                        snap = get_remote_snapshot()
                        ver = snap.get("version", 0)
                        conn_flag = snap.get("remote_connected", False)
                        if ver != last_ver or conn_flag != last_conn:
                            payload = f"data: {json.dumps(snap, ensure_ascii=False)}\n\n".encode("utf-8")
                            self.wfile.write(payload)
                            self.wfile.flush()
                            last_ver = ver
                            last_conn = conn_flag
                            last_ping = time.time()
                        elif time.time() - last_ping >= 10.0:
                            self.wfile.write(b": keepalive\n\n")
                            self.wfile.flush()
                            last_ping = time.time()
                        time.sleep(0.25)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return


            if path == "/api/import/google-sheets/sync-status":
                conn = get_db_connection()
                try:
                    s = get_all_settings(conn)
                    return self._send_json({
                        "enabled": s.get("gs_sync_enabled") in (True, "true", "1"),
                        "url": s.get("gs_sync_url") or "",
                        "interval_sec": int(s.get("gs_sync_interval_sec") or 15),
                        "last_at": s.get("gs_sync_last_at") or "",
                        "last_inserted": int(s.get("gs_sync_last_inserted") or 0),
                        "last_error": s.get("gs_sync_last_error") or "",
                    })
                finally:
                    conn.close()


            if path == "/api/settings":
                conn = get_db_connection()
                try:
                    return self._send_json({"settings": get_all_settings(conn)})
                finally:
                    conn.close()

            if path == "/api/participants":
                q = (qs.get("q", [""])[0] or "").strip().lower()
                conn = get_db_connection()
                try:
                    rows = conn.execute("SELECT * FROM participants ORDER BY id DESC").fetchall()
                    items = [row_to_participant(r) for r in rows]
                    if q:
                        filtered = []
                        for it in items:
                            hay = " ".join(
                                [
                                    it["employee_id"],
                                    it["full_name"],
                                    it["position"],
                                    it["department"],
                                    " ".join(str(v) for v in it["extra_data"].values()),
                                ]
                            ).lower()
                            if q in hay:
                                filtered.append(it)
                        items = filtered
                    return self._send_json({"participants": items, "total": len(items)})
                finally:
                    conn.close()

            if path == "/api/prizes":
                conn = get_db_connection()
                try:
                    rows = conn.execute(
                        """
                        SELECT pr.*,
                               (SELECT COUNT(*) FROM winners w WHERE w.prize_id = pr.id AND COALESCE(w.status, 'won') = 'won') AS won_count
                        FROM prizes pr
                        ORDER BY CASE WHEN pr.prize_type = 'grand' THEN 0 ELSE 1 END ASC, pr.sort_order ASC, pr.id ASC
                        """
                    ).fetchall()
                    prizes = []
                    for r in rows:
                        qty = r["quantity"]
                        init_qty = (r["initial_quantity"] if "initial_quantity" in r.keys() and r["initial_quantity"] else qty)
                        won = r["won_count"]
                        elig = len(get_eligible_participants(conn, r["id"], r["prize_type"]))
                        prizes.append(
                            {
                                "id": r["id"],
                                "name": r["name"],
                                "prize_type": r["prize_type"],
                                "quantity": qty,
                                "initial_quantity": init_qty,
                                "added_quantity": max(0, qty - init_qty),
                                "won_count": won,
                                "remaining_count": max(0, qty - won),
                                "eligible_count": elig,
                                "image_path": r["image_path"] or "",
                                "sort_order": r["sort_order"],
                                "created_at": r["created_at"],
                            }
                        )
                    return self._send_json({"prizes": prizes})
                finally:
                    conn.close()

            if path.startswith("/api/draw/eligible/"):
                prize_id = int(path.split("/")[-1])
                conn = get_db_connection()
                try:
                    pr = conn.execute("SELECT * FROM prizes WHERE id = ?", (prize_id,)).fetchone()
                    if not pr:
                        return self._send_json({"error": "ไม่พบรายการรางวัล"}, status=404)
                    won_cnt = conn.execute("SELECT COUNT(*) FROM winners WHERE prize_id = ? AND COALESCE(status, 'won') = 'won'", (prize_id,)).fetchone()[0]
                    remaining = max(0, pr["quantity"] - won_cnt)
                    eligible = get_eligible_participants(conn, prize_id, pr["prize_type"])
                    return self._send_json(
                        {
                            "prize": {
                                "id": pr["id"],
                                "name": pr["name"],
                                "prize_type": pr["prize_type"],
                                "quantity": pr["quantity"],
                                "initial_quantity": (pr["initial_quantity"] if "initial_quantity" in pr.keys() and pr["initial_quantity"] else pr["quantity"]),
                                "won_count": won_cnt,
                                "remaining_count": remaining,
                                "image_path": pr["image_path"] or "",
                            },
                            "eligible": eligible,
                            "eligible_count": len(eligible),
                        }
                    )
                finally:
                    conn.close()

            if path == "/api/winners":
                q = (qs.get("q", [""])[0] or "").strip().lower()
                prize_type = (qs.get("prize_type", [""])[0] or "").strip()
                prize_id = (qs.get("prize_id", [""])[0] or "").strip()
                conn = get_db_connection()
                try:
                    rows = conn.execute("SELECT * FROM winners ORDER BY id DESC").fetchall()
                    winners = []
                    for r in rows:
                        row_status = (r["status"] if "status" in r.keys() and r["status"] else "won")
                        row_claim = (r["claim_status"] if "claim_status" in r.keys() and r["claim_status"] else "pending")
                        if prize_type == "absent":
                            if row_status != "absent":
                                continue
                        elif prize_type in ("received", "not_received", "pending"):
                            if row_status == "absent" or row_claim != prize_type:
                                continue
                        elif prize_type and r["prize_type"] != prize_type:
                            continue
                        if prize_id and str(r["prize_id"]) != prize_id:
                            continue
                        try:
                            extra = json.loads(r["extra_data"] or "{}")
                        except Exception:
                            extra = {}
                        item = {
                            "id": r["id"],
                            "prize_id": r["prize_id"],
                            "participant_id": r["participant_id"],
                            "prize_name": r["prize_name"],
                            "prize_type": r["prize_type"],
                            "employee_id": r["employee_id"] or "",
                            "full_name": r["full_name"],
                            "position": r["position"] or "",
                            "department": r["department"] or "",
                            "photo_path": r["photo_path"] or "",
                            "extra_data": extra,
                            "status": row_status,
                            "claim_status": (r["claim_status"] if "claim_status" in r.keys() and r["claim_status"] else "pending"),
                            "won_at": r["won_at"],
                        }
                        if q:
                            hay = f"{item['prize_name']} {item['employee_id']} {item['full_name']} {item['position']} {item['department']}".lower()
                            if q not in hay:
                                continue
                        winners.append(item)
                    return self._send_json({"winners": winners, "total": len(winners)})
                finally:
                    conn.close()

            if path == "/api/winners/export":
                conn = get_db_connection()
                try:
                    rows = conn.execute("SELECT * FROM winners ORDER BY id ASC").fetchall()
                    wb = openpyxl.Workbook()
                    ws = wb.active
                    ws.title = "ประวัติผู้ได้รับรางวัล"
                    headers = [
                        "ลำดับ",
                        "ชื่อรางวัล",
                        "ประเภทรางวัล",
                        "สถานะ",
                        "สถานะการรับของรางวัล",
                        "รหัสพนักงาน",
                        "ชื่อ-นามสกุล",
                        "ตำแหน่ง",
                        "แผนก",
                        "วันที่และเวลาที่ได้รับรางวัล",
                    ]
                    ws.append(headers)
                    header_fill = PatternFill(start_color="1F1F2E", end_color="1F1F2E", fill_type="solid")
                    header_font = Font(color="FFD700", bold=True, size=12)
                    for col_idx in range(1, len(headers) + 1):
                        cell = ws.cell(row=1, column=col_idx)
                        cell.fill = header_fill
                        cell.font = header_font
                        cell.alignment = Alignment(horizontal="center", vertical="center")

                    for idx, r in enumerate(rows, start=1):
                        ptype_th = "รางวัลใหญ่ (Grand Prize)" if r["prize_type"] == "grand" else "รางวัลธรรมดา"
                        st_label = "ไม่อยู่ / สละสิทธิ์" if (r["status"] if "status" in r.keys() else "won") == "absent" else "ได้รับรางวัล"
                        claim_raw = (r["claim_status"] if "claim_status" in r.keys() and r["claim_status"] else "pending")
                        claim_label = {"received": "รับแล้ว", "not_received": "ยังไม่ได้รับ"}.get(claim_raw, "รอดำเนินการ")
                        if (r["status"] if "status" in r.keys() else "won") == "absent":
                            claim_label = "-"
                        ws.append(
                            [
                                idx,
                                r["prize_name"],
                                ptype_th,
                                st_label,
                                claim_label,
                                r["employee_id"] or "-",
                                r["full_name"],
                                r["position"] or "-",
                                r["department"] or "-",
                                r["won_at"],
                            ]
                        )

                    for col in ws.columns:
                        max_len = max(len(str(c.value or "")) for c in col)
                        ws.column_dimensions[col[0].column_letter].width = min(max(max_len + 6, 14), 45)

                    out = io.BytesIO()
                    wb.save(out)
                    return self._send_bytes(
                        out.getvalue(),
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        filename=f"lucky_draw_winners_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.xlsx",
                    )
                finally:
                    conn.close()

            if path == "/api/backup/export":
                conn = get_db_connection()
                try:
                    data = {
                        "exported_at": now_iso(),
                        "settings": get_all_settings(conn),
                        "participants": [dict(r) for r in conn.execute("SELECT * FROM participants ORDER BY id ASC").fetchall()],
                        "prizes": [dict(r) for r in conn.execute("SELECT * FROM prizes ORDER BY id ASC").fetchall()],
                        "winners": [dict(r) for r in conn.execute("SELECT * FROM winners ORDER BY id ASC").fetchall()],
                    }
                    payload = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
                    return self._send_bytes(
                        payload,
                        "application/json; charset=utf-8",
                        filename=f"lucky_draw_backup_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.json",
                    )
                finally:
                    conn.close()

            return self.send_error(HTTPStatus.NOT_FOUND)
        except Exception as e:
            return self._send_json({"error": str(e)}, status=500)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            if path == "/api/remote/heartbeat":
                with REMOTE_LOCK:
                    REMOTE_STATE["remote_last_seen"] = time.time()
                return self._send_json(get_remote_snapshot())

            if path == "/api/remote/select-prize":
                body = self._read_json_body()
                prize_id = body.get("prize_id")
                draw_count = max(1, int(body.get("draw_count") or 1))
                if not prize_id:
                    with REMOTE_LOCK:
                        REMOTE_STATE["status"] = "idle"
                        REMOTE_STATE["prize_id"] = None
                        REMOTE_STATE["prize"] = None
                        REMOTE_STATE["draw_count"] = 1
                        REMOTE_STATE["winners"] = []
                        REMOTE_STATE["spin_candidates"] = []
                        REMOTE_STATE["prize_status"] = None
                        REMOTE_STATE["version"] += 1
                        REMOTE_STATE["updated_at"] = time.time()
                    return self._send_json(get_remote_snapshot())

                conn = get_db_connection()
                try:
                    pr = conn.execute("SELECT * FROM prizes WHERE id = ?", (int(prize_id),)).fetchone()
                    if not pr:
                        return self._send_json({"error": "ไม่พบรายการรางวัล"}, status=404)
                    won_cnt = conn.execute(
                        "SELECT COUNT(*) FROM winners WHERE prize_id = ? AND COALESCE(status, 'won') = 'won'",
                        (int(prize_id),),
                    ).fetchone()[0]
                    elig = get_eligible_participants(conn, int(prize_id), pr["prize_type"])
                    pr_obj = {
                        "id": pr["id"],
                        "name": pr["name"],
                        "prize_type": pr["prize_type"],
                        "quantity": pr["quantity"],
                        "won_count": won_cnt,
                        "remaining_count": max(0, pr["quantity"] - won_cnt),
                        "eligible_count": len(elig),
                        "image_path": pr["image_path"] or "",
                    }
                    draw_count = max(1, min(draw_count, pr_obj["remaining_count"] or 1))
                    with REMOTE_LOCK:
                        REMOTE_STATE["status"] = "ready"
                        REMOTE_STATE["prize_id"] = pr["id"]
                        REMOTE_STATE["prize"] = pr_obj
                        REMOTE_STATE["draw_count"] = draw_count
                        REMOTE_STATE["winners"] = []
                        REMOTE_STATE["spin_candidates"] = []
                        REMOTE_STATE["prize_status"] = {
                            "quantity": pr["quantity"],
                            "won_count": won_cnt,
                            "remaining_count": pr_obj["remaining_count"],
                        }
                        REMOTE_STATE["version"] += 1
                        REMOTE_STATE["updated_at"] = time.time()
                    return self._send_json(get_remote_snapshot())
                finally:
                    conn.close()

            if path == "/api/remote/close-winner":
                body = self._read_json_body()
                next_status = body.get("status", "ready")
                with REMOTE_LOCK:
                    if next_status == "announced":
                        REMOTE_STATE["status"] = "announced"
                    elif next_status == "idle" or not REMOTE_STATE.get("prize_id"):
                        REMOTE_STATE["status"] = "idle"
                        REMOTE_STATE["prize_id"] = None
                        REMOTE_STATE["prize"] = None
                        REMOTE_STATE["winners"] = []
                        REMOTE_STATE["spin_candidates"] = []
                    else:
                        REMOTE_STATE["status"] = "ready"
                        REMOTE_STATE["winners"] = []
                        REMOTE_STATE["spin_candidates"] = []
                    REMOTE_STATE["version"] += 1
                    REMOTE_STATE["updated_at"] = time.time()
                return self._send_json(get_remote_snapshot())

            if path == "/api/remote/start":
                body = self._read_json_body()
                if not DRAW_LOCK.acquire(blocking=False):
                    return self._send_json({"error": "ระบบกำลังดำเนินการสุ่มรางวัลอยู่ กรุณารอสักครู่"}, status=429)
                resp_data, resp_status = {}, 500
                try:
                    with REMOTE_LOCK:
                        cur_pid = body.get("prize_id") or REMOTE_STATE.get("prize_id")
                        cur_n = body.get("batch_size") or REMOTE_STATE.get("draw_count") or 1
                    if not cur_pid:
                        return self._send_json({"error": "กรุณาเลือกรางวัลบนหน้าจอหลักก่อน"}, status=400)
                    prize_id = int(cur_pid)
                    explicit_n = max(1, int(cur_n))
                    absent_ids = set(body.get("absent_ids") or [])
                    conn = get_db_connection()
                    try:
                        conn.execute("BEGIN IMMEDIATE")
                        pr = conn.execute("SELECT * FROM prizes WHERE id = ?", (prize_id,)).fetchone()
                        if not pr:
                            conn.execute("ROLLBACK")
                            resp_data, resp_status = {"error": "ไม่พบรายการรางวัล"}, 404
                        else:
                            won_cnt = conn.execute(
                                "SELECT COUNT(*) FROM winners WHERE prize_id = ? AND COALESCE(status, 'won') = 'won'",
                                (prize_id,),
                            ).fetchone()[0]
                            max_qty = pr["quantity"]
                            remaining_qty = max(0, max_qty - won_cnt)
                            eligible = get_eligible_participants(conn, prize_id, pr["prize_type"])
                            filtered_elig = [e for e in eligible if e["id"] not in absent_ids] or eligible
                            if remaining_qty <= 0:
                                # HARD CAP: draw page can never add prizes. Only the back office can raise the quantity.
                                conn.execute("ROLLBACK")
                                resp_data, resp_status = {"error": f"รางวัล '{pr['name']}' สุ่มครบจำนวนสูงสุดแล้ว ไม่สามารถสุ่มเพิ่มได้ (เพิ่มจำนวนรางวัลได้ที่หลังบ้านเท่านั้น)"}, 400
                            elif not filtered_elig:
                                conn.execute("ROLLBACK")
                                resp_data, resp_status = {"error": "ไม่มีผู้เข้าร่วมที่มีสิทธิ์สุ่มรางวัลนี้เหลืออยู่"}, 400
                            else:
                                draw_count = min(explicit_n, len(filtered_elig), remaining_qty)
                                pool_copy = list(filtered_elig)
                                chosen_list = []
                                while len(chosen_list) < draw_count and pool_copy:
                                    pick = secrets.choice(pool_copy)
                                    chosen_list.append(pick)
                                    pool_copy.remove(pick)
                                ts = now_iso()
                                winner_payloads = []
                                for winner in chosen_list:
                                    conn.execute(
                                        """
                                        INSERT INTO winners (
                                            prize_id, participant_id, prize_name, prize_type,
                                            employee_id, full_name, position, department,
                                            photo_path, extra_data, won_at
                                        )
                                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                        """,
                                        (
                                            pr["id"],
                                            winner["id"],
                                            pr["name"],
                                            pr["prize_type"],
                                            winner["employee_id"],
                                            winner["full_name"],
                                            winner["position"],
                                            winner["department"],
                                            winner["photo_path"],
                                            json.dumps(winner["extra_data"], ensure_ascii=False),
                                            ts,
                                        ),
                                    )
                                    new_wid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
                                    winner_payloads.append({
                                        "winner_id": new_wid,
                                        "participant_id": winner["id"],
                                        "prize_id": pr["id"],
                                        "prize_name": pr["name"],
                                        "prize_type": pr["prize_type"],
                                        "employee_id": winner["employee_id"],
                                        "full_name": winner["full_name"],
                                        "position": winner["position"],
                                        "department": winner["department"],
                                        "photo_path": winner["photo_path"],
                                        "extra_data": winner["extra_data"],
                                        "won_at": ts,
                                    })
                                conn.execute("COMMIT")
                                new_won = won_cnt + len(winner_payloads)
                                new_rem = max(0, max_qty - new_won)
                                # Build shared spin sequence for synchronized animation on projector & mobile
                                cands = list(filtered_elig)
                                spin_seq = [secrets.choice(cands) for _ in range(min(30, max(12, len(cands))))]
                                if winner_payloads:
                                    spin_seq.append({
                                        "id": winner_payloads[0]["participant_id"],
                                        "full_name": winner_payloads[0]["full_name"],
                                        "position": winner_payloads[0]["position"],
                                        "department": winner_payloads[0]["department"],
                                        "employee_id": winner_payloads[0]["employee_id"],
                                        "photo_path": winner_payloads[0]["photo_path"],
                                        "extra_data": winner_payloads[0]["extra_data"],
                                    })
                                pr_obj = {
                                    "id": pr["id"],
                                    "name": pr["name"],
                                    "prize_type": pr["prize_type"],
                                    "quantity": max_qty,
                                    "won_count": new_won,
                                    "remaining_count": new_rem,
                                    "eligible_count": max(0, len(filtered_elig) - len(winner_payloads)),
                                    "image_path": pr["image_path"] or "",
                                }
                                with REMOTE_LOCK:
                                    REMOTE_STATE["status"] = "spinning"
                                    REMOTE_STATE["prize_id"] = pr["id"]
                                    REMOTE_STATE["prize"] = pr_obj
                                    REMOTE_STATE["draw_count"] = draw_count
                                    REMOTE_STATE["spin_candidates"] = spin_seq
                                    REMOTE_STATE["winners"] = winner_payloads
                                    REMOTE_STATE["prize_status"] = {
                                        "quantity": max_qty,
                                        "won_count": new_won,
                                        "remaining_count": new_rem,
                                    }
                                    REMOTE_STATE["spin_id"] += 1
                                    REMOTE_STATE["spin_started_at"] = time.time()
                                    REMOTE_STATE["version"] += 1
                                    REMOTE_STATE["updated_at"] = time.time()
                                resp_data = get_remote_snapshot()
                                resp_status = 200
                    except Exception as e:
                        try:
                            conn.execute("ROLLBACK")
                        except Exception:
                            pass
                        resp_data, resp_status = {"error": str(e)}, 500
                    finally:
                        conn.close()
                finally:
                    DRAW_LOCK.release()
                return self._send_json(resp_data, status=resp_status)


            if path == "/api/upload-image":
                ctype = self.headers.get("Content-Type", "")
                raw = self._read_raw_body()
                if "multipart/form-data" in ctype:
                    fields, files = parse_multipart(ctype, raw)
                    category = fields.get("category", "avatars")
                    f = files.get("file")
                    if not f:
                        return self._send_json({"error": "ไม่พบไฟล์รูปภาพ"}, status=400)
                    ext = Path(f["filename"]).suffix.lower()
                    if ext and ext not in ALLOWED_IMAGE_EXTS:
                        return self._send_json({"error": "รองรับเฉพาะไฟล์ JPG, JPEG, PNG และ WEBP"}, status=400)
                    saved_url = save_resized_image(f["data"], category=category)
                    return self._send_json({"url": saved_url, "status": "saved", "timestamp": now_iso()})
                else:
                    body = json.loads(raw.decode("utf-8"))
                    category = body.get("category", "avatars")
                    img_url = body.get("url", "")
                    if not img_url:
                        return self._send_json({"error": "กรุณาระบุ URL รูปภาพ"}, status=400)
                    saved_url = download_and_save_image(img_url, category=category)
                    return self._send_json({"url": saved_url, "status": "saved", "timestamp": now_iso()})

            if path == "/api/import/preview":
                ctype = self.headers.get("Content-Type", "")
                raw = self._read_raw_body()
                if "multipart/form-data" in ctype:
                    fields, files = parse_multipart(ctype, raw)
                    f = files.get("file")
                    if not f:
                        return self._send_json({"error": "กรุณาเลือกไฟล์ Excel (.xlsx) หรือ CSV"}, status=400)
                    headers, records = parse_tabular_bytes(f["data"], f["filename"])
                else:
                    body = json.loads(raw.decode("utf-8"))
                    gs_url = (body.get("google_sheets_url") or "").strip()
                    if not gs_url:
                        return self._send_json({"error": "กรุณาระบุลิงก์ Google Sheets"}, status=400)
                    try:
                        headers, records = fetch_google_sheets_tabular(gs_url)
                    except ValueError as gs_err:
                        return self._send_json({"error": str(gs_err)}, status=400)

                if not headers:
                    return self._send_json({"error": "ไม่พบข้อมูลในไฟล์หรือชีต"}, status=400)

                return self._send_json(
                    {
                        "headers": headers,
                        "preview_rows": records[:10],
                        "total_rows": len(records),
                        "suggested_mapping": auto_guess_mapping(headers),
                        "records": records,
                    }
                )

            if path == "/api/import/google-sheets/sync-config":
                body = self._read_json_body()
                enabled = bool(body.get("enabled"))
                gs_url = (body.get("url") or "").strip()
                interval_sec = max(5, int(body.get("interval_sec") or 15))
                mapping = body.get("mapping")
                if enabled and not gs_url:
                    return self._send_json({"error": "กรุณาวางลิงก์ Google Sheets ก่อนเปิด Auto-Sync"}, status=400)
                conn = get_db_connection()
                try:
                    pairs = {
                        "gs_sync_enabled": enabled,
                        "gs_sync_url": gs_url,
                        "gs_sync_interval_sec": interval_sec,
                    }
                    if isinstance(mapping, dict):
                        pairs["gs_sync_mapping"] = mapping
                    for k, v in pairs.items():
                        conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (k, json.dumps(v, ensure_ascii=False)))
                    conn.commit()
                finally:
                    conn.close()
                result = {"status": "saved", "enabled": enabled, "inserted": 0}
                if enabled and gs_url:
                    try:
                        sync_res = sync_google_sheets_once(gs_url, mapping if isinstance(mapping, dict) else None)
                        result.update(sync_res)
                    except Exception as e:
                        return self._send_json({"error": str(e)}, status=400)
                return self._send_json(result)

            if path == "/api/import/google-sheets/sync-now":
                body = self._read_json_body()
                conn = get_db_connection()
                try:
                    s = get_all_settings(conn)
                finally:
                    conn.close()
                gs_url = (body.get("url") or s.get("gs_sync_url") or "").strip()
                if not gs_url:
                    return self._send_json({"error": "กรุณาวางลิงก์ Google Sheets ก่อนซิงก์"}, status=400)
                mapping = body.get("mapping") or (s.get("gs_sync_mapping") if isinstance(s.get("gs_sync_mapping"), dict) else None)
                try:
                    sync_res = sync_google_sheets_once(gs_url, mapping)
                    return self._send_json({"status": "synced", **sync_res})
                except Exception as e:
                    return self._send_json({"error": str(e)}, status=400)

            if path == "/api/import/commit":
                body = self._read_json_body()
                records = body.get("records") or []
                mapping = body.get("mapping") or {}
                duplicate_mode = body.get("duplicate_mode", "skip")
                replace_all = bool(body.get("replace_all"))

                col_name = mapping.get("full_name", "")
                col_pos = mapping.get("position", "")
                col_dept = mapping.get("department", "")
                col_emp = mapping.get("employee_id", "")
                col_photo = mapping.get("photo_url", "")

                if not col_name:
                    return self._send_json({"error": "กรุณาเลือกคอลัมน์สำหรับ ชื่อ-นามสกุล"}, status=400)

                conn = get_db_connection()
                inserted = 0
                updated = 0
                skipped = 0
                image_errors = 0
                ts = now_iso()

                # Pre-download unique image URLs in parallel so large imports never time out
                unique_img_urls = []
                if col_photo:
                    seen_u = set()
                    for rec in records:
                        u = str(rec.get(col_photo, "")).strip()
                        if u and u.startswith(("http://", "https://")) and u not in seen_u:
                            seen_u.add(u)
                            unique_img_urls.append(u)
                img_cache = {}
                if unique_img_urls:
                    def _dl_one(u):
                        try:
                            return u, download_and_save_image(u, category="avatars")
                        except Exception:
                            return u, normalize_image_url(u)
                    with ThreadPoolExecutor(max_workers=8) as pool:
                        for u, local_u in pool.map(_dl_one, unique_img_urls[:150]):
                            img_cache[u] = local_u

                try:
                    conn.execute("BEGIN IMMEDIATE")
                    if replace_all:
                        conn.execute("DELETE FROM participants")
                    for rec in records:
                        full_name = str(rec.get(col_name, "")).strip()
                        if not full_name:
                            continue
                        emp_id = str(rec.get(col_emp, "")).strip() if col_emp else ""
                        pos = str(rec.get(col_pos, "")).strip() if col_pos else ""
                        dept = str(rec.get(col_dept, "")).strip() if col_dept else ""
                        photo_url = str(rec.get(col_photo, "")).strip() if col_photo else ""

                        local_photo = ""
                        if photo_url:
                            if photo_url in img_cache:
                                local_photo = img_cache[photo_url]
                            else:
                                try:
                                    local_photo = download_and_save_image(photo_url, category="avatars")
                                except Exception:
                                    image_errors += 1
                                    local_photo = normalize_image_url(photo_url) if photo_url.startswith(("http://", "https://")) else ""

                        extra_json = json.dumps(rec, ensure_ascii=False)

                        existing = None
                        if emp_id:
                            existing = conn.execute(
                                "SELECT id, photo_path FROM participants WHERE employee_id = ?",
                                (emp_id,),
                            ).fetchone()
                        if not existing:
                            existing = conn.execute(
                                "SELECT id, photo_path FROM participants WHERE LOWER(TRIM(full_name)) = LOWER(?)",
                                (full_name,),
                            ).fetchone()

                        if existing:
                            if duplicate_mode == "update":
                                final_photo = local_photo or existing["photo_path"]
                                conn.execute(
                                    """
                                    UPDATE participants
                                    SET full_name = ?, position = ?, department = ?, photo_path = ?, extra_data = ?, updated_at = ?
                                    WHERE id = ?
                                    """,
                                    (full_name, pos, dept, final_photo, extra_json, ts, existing["id"]),
                                )
                                updated += 1
                            else:
                                skipped += 1
                        else:
                            conn.execute(
                                """
                                INSERT INTO participants (employee_id, full_name, position, department, photo_path, extra_data, created_at, updated_at)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                                """,
                                (emp_id, full_name, pos, dept, local_photo, extra_json, ts, ts),
                            )
                            inserted += 1
                    deduplicate_participants_in_db(conn)
                    conn.execute("COMMIT")
                except Exception as e:
                    conn.execute("ROLLBACK")
                    return self._send_json({"error": f"บันทึกข้อมูลไม่สำเร็จ: {e}"}, status=500)
                finally:
                    conn.close()

                return self._send_json(
                    {
                        "status": "saved",
                        "timestamp": ts,
                        "inserted": inserted,
                        "updated": updated,
                        "skipped_duplicates": skipped,
                        "image_errors": image_errors,
                    }
                )

            if path == "/api/participants":
                body = self._read_json_body()
                full_name = (body.get("full_name") or "").strip()
                if not full_name:
                    return self._send_json({"error": "กรุณาระบุชื่อ-นามสกุล"}, status=400)
                emp_id = (body.get("employee_id") or "").strip()
                pos = (body.get("position") or "").strip()
                dept = (body.get("department") or "").strip()
                photo_path = (body.get("photo_path") or "").strip()
                extra_data = body.get("extra_data") or {}

                if photo_path and photo_path.startswith(("http://", "https://")):
                    try:
                        photo_path = download_and_save_image(photo_path, category="avatars")
                    except Exception:
                        photo_path = ""

                conn = get_db_connection()
                ts = now_iso()
                try:
                    if emp_id:
                        dup = conn.execute(
                            "SELECT id FROM participants WHERE employee_id = ?", (emp_id,)
                        ).fetchone()
                        if dup:
                            return self._send_json(
                                {"error": f"รหัสพนักงาน '{emp_id}' มีอยู่ในระบบแล้ว (ห้ามซ้ำ)"}, status=409
                            )
                    cur = conn.execute(
                        """
                        INSERT INTO participants (employee_id, full_name, position, department, photo_path, extra_data, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (emp_id, full_name, pos, dept, photo_path, json.dumps(extra_data, ensure_ascii=False), ts, ts),
                    )
                    row = conn.execute("SELECT * FROM participants WHERE id = ?", (cur.lastrowid,)).fetchone()
                    return self._send_json({"participant": row_to_participant(row), "status": "saved", "timestamp": ts}, status=201)
                finally:
                    conn.close()

            if path == "/api/prizes":
                body = self._read_json_body()
                name = (body.get("name") or "").strip()
                prize_type = body.get("prize_type", "normal")
                if prize_type not in ("normal", "grand"):
                    prize_type = "normal"
                quantity = max(1, int(body.get("quantity", 1)))
                image_path = (body.get("image_path") or "").strip()
                if image_path and image_path.startswith(("http://", "https://")):
                    try:
                        image_path = download_and_save_image(image_path, category="prizes")
                    except Exception:
                        image_path = ""
                if not name:
                    return self._send_json({"error": "กรุณาระบุชื่อรางวัล"}, status=400)

                conn = get_db_connection()
                ts = now_iso()
                try:
                    cur = conn.execute(
                        """
                        INSERT INTO prizes (name, prize_type, quantity, initial_quantity, image_path, created_at)
                        VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (name, prize_type, quantity, quantity, image_path, ts),
                    )
                    return self._send_json({"id": cur.lastrowid, "status": "saved", "timestamp": ts}, status=201)
                finally:
                    conn.close()

            if path.startswith("/api/draw/execute/"):
                prize_id = int(path.split("/")[-1])
                if not DRAW_LOCK.acquire(blocking=False):
                    return self._send_json(
                        {"error": "ระบบกำลังดำเนินการสุ่มรางวัลอยู่ กรุณารอสักครู่ (ป้องกันการกดสุ่มซ้ำ)"}, status=429
                    )
                resp_data, resp_status = {}, 500
                try:
                    conn = get_db_connection()
                    try:
                        conn.execute("BEGIN IMMEDIATE")
                        pr = conn.execute("SELECT * FROM prizes WHERE id = ?", (prize_id,)).fetchone()
                        if not pr:
                            conn.execute("ROLLBACK")
                            resp_data, resp_status = {"error": "ไม่พบรายการรางวัล"}, 404
                        else:
                            req_body = {}
                            try:
                                req_body = self._read_json_body()
                            except Exception:
                                req_body = {}
                            won_cnt = conn.execute(
                                "SELECT COUNT(*) FROM winners WHERE prize_id = ? AND COALESCE(status, 'won') = 'won'", (prize_id,)
                            ).fetchone()[0]
                            req_batch_size = req_body.get("batch_size")
                            explicit_n = int(req_batch_size) if req_batch_size and int(req_batch_size) >= 1 else None
                            max_qty = pr["quantity"]
                            if won_cnt >= max_qty:
                                conn.execute("ROLLBACK")
                                resp_data, resp_status = {"error": f"รางวัล '{pr['name']}' สุ่มครบจำนวนสูงสุดแล้ว ไม่สามารถสุ่มเพิ่มได้ (เพิ่มจำนวนรางวัลได้ที่หลังบ้านเท่านั้น)"}, 400
                            else:
                                eligible = get_eligible_participants(conn, prize_id, pr["prize_type"])
                                if not eligible:
                                    conn.execute("ROLLBACK")
                                    msg = (
                                        "ไม่มีผู้มีสิทธิ์ลุ้นรางวัลใหญ่ (ผู้เข้าร่วมทุกคนได้รับรางวัลธรรมดาไปแล้ว หรือไม่มีรายชื่อในระบบ)"
                                        if pr["prize_type"] == "grand"
                                        else "ไม่มีผู้เข้าร่วมที่มีสิทธิ์สุ่มรางวัลนี้เหลืออยู่"
                                    )
                                    resp_data, resp_status = {"error": msg}, 400
                                else:
                                    absent_ids = set(req_body.get("absent_ids") or [])
                                    filtered_elig = [e for e in eligible if e["id"] not in absent_ids]
                                    if not filtered_elig:
                                        filtered_elig = eligible
                                    first_id = req_body.get("first_winner_id")
                                    rem_qty = max(0, max_qty - won_cnt)
                                    if explicit_n is not None:
                                        draw_count = min(explicit_n, len(filtered_elig), rem_qty)
                                    else:
                                        is_batch = bool(req_body.get("batch", False)) and pr["prize_type"] == "normal"
                                        draw_count = min(rem_qty, len(filtered_elig)) if is_batch else 1
                                    pool_copy = list(filtered_elig)
                                    chosen_list = []
                                    if first_id is not None:
                                        matched = [e for e in pool_copy if e["id"] == first_id]
                                        if matched:
                                            chosen_list.append(matched[0])
                                            pool_copy.remove(matched[0])
                                    while len(chosen_list) < draw_count and pool_copy:
                                        pick = secrets.choice(pool_copy)
                                        chosen_list.append(pick)
                                        pool_copy.remove(pick)
                                    ts = now_iso()
                                    winner_payloads = []
                                    for winner in chosen_list:
                                        conn.execute(
                                            """
                                            INSERT INTO winners (
                                                prize_id, participant_id, prize_name, prize_type,
                                                employee_id, full_name, position, department,
                                                photo_path, extra_data, won_at
                                            )
                                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                            """,
                                            (
                                                pr["id"],
                                                winner["id"],
                                                pr["name"],
                                                pr["prize_type"],
                                                winner["employee_id"],
                                                winner["full_name"],
                                                winner["position"],
                                                winner["department"],
                                                winner["photo_path"],
                                                json.dumps(winner["extra_data"], ensure_ascii=False),
                                                ts,
                                            ),
                                        )
                                        new_wid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
                                        winner_payloads.append(
                                            {
                                                **winner,
                                                "winner_id": new_wid,
                                                "prize_id": pr["id"],
                                                "prize_name": pr["name"],
                                                "prize_type": pr["prize_type"],
                                                "prize_image": pr["image_path"] or "",
                                                "won_at": ts,
                                            }
                                        )
                                    conn.execute("COMMIT")
                                    new_won_cnt = won_cnt + len(chosen_list)
                                    resp_data = {
                                        "status": "saved",
                                        "timestamp": ts,
                                        "winner": winner_payloads[0],
                                        "winners": winner_payloads,
                                        "prize_status": {
                                            "id": pr["id"],
                                            "quantity": max_qty,
                                            "won_count": new_won_cnt,
                                            "remaining_count": max(0, max_qty - new_won_cnt),
                                        },
                                    }
                                    resp_status = 200
                    except sqlite3.IntegrityError:
                        conn.execute("ROLLBACK")
                        resp_data, resp_status = {"error": "ตรวจพบการบันทึกผู้ชนะซ้ำ ระบบได้ป้องกันการบันทึกซ้ำแล้ว"}, 409
                    except Exception as e:
                        conn.execute("ROLLBACK")
                        resp_data, resp_status = {"error": str(e)}, 500
                    finally:
                        conn.close()
                finally:
                    DRAW_LOCK.release()
                return self._send_json(resp_data, status=resp_status)

            if path.startswith("/api/winners/") and path.endswith("/claim"):
                wid = int(path.split("/")[-2])
                body = self._read_json_body()
                claim = (body.get("claim_status") or "").strip()
                if claim not in ("pending", "received", "not_received"):
                    return self._send_json({"error": "สถานะการรับของรางวัลไม่ถูกต้อง"}, status=400)
                conn = get_db_connection()
                try:
                    row = conn.execute("SELECT id, status FROM winners WHERE id = ?", (wid,)).fetchone()
                    if not row:
                        return self._send_json({"error": "ไม่พบรายการผู้ชนะ"}, status=404)
                    conn.execute("UPDATE winners SET claim_status = ? WHERE id = ?", (claim, wid))
                finally:
                    conn.close()
                bump_data_rev()
                return self._send_json({"status": "saved", "timestamp": now_iso(), "claim_status": claim})

            if path.startswith("/api/draw/forfeit/"):
                winner_id = int(path.split("/")[-1])
                conn = get_db_connection()
                ts = now_iso()
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    old_w = conn.execute("SELECT * FROM winners WHERE id = ?", (winner_id,)).fetchone()
                    if not old_w:
                        conn.execute("ROLLBACK")
                        return self._send_json({"error": "ไม่พบข้อมูลผู้ชนะ"}, status=404)
                    conn.execute("UPDATE winners SET status = 'absent' WHERE id = ?", (winner_id,))
                    conn.execute("COMMIT")
                    return self._send_json({
                        "status": "saved",
                        "timestamp": ts,
                        "prize_id": old_w["prize_id"],
                        "absent_participant_id": old_w["participant_id"],
                        "absent_name": old_w["full_name"],
                    })
                except Exception as e:
                    conn.execute("ROLLBACK")
                    return self._send_json({"error": str(e)}, status=500)
                finally:
                    conn.close()

            if path.startswith("/api/draw/redraw/"):
                winner_id = int(path.split("/")[-1])
                req_body = {}
                try:
                    req_body = self._read_json_body()
                except Exception:
                    req_body = {}
                absent_ids = set(req_body.get("absent_ids") or [])
                if not DRAW_LOCK.acquire(blocking=False):
                    return self._send_json({"error": "ระบบกำลังดำเนินการอยู่ กรุณารอสักครู่"}, status=429)
                resp_data, resp_status = {}, 500
                try:
                    conn = get_db_connection()
                    try:
                        conn.execute("BEGIN IMMEDIATE")
                        old_w = conn.execute("SELECT * FROM winners WHERE id = ?", (winner_id,)).fetchone()
                        if not old_w:
                            conn.execute("ROLLBACK")
                            resp_data, resp_status = {"error": "ไม่พบข้อมูลผู้ชนะเดิม"}, 404
                        else:
                            absent_ids.add(old_w["participant_id"])
                            pr = conn.execute("SELECT * FROM prizes WHERE id = ?", (old_w["prize_id"],)).fetchone()
                            conn.execute("UPDATE winners SET status = 'absent' WHERE id = ?", (winner_id,))
                            eligible = [
                                e for e in get_eligible_participants(conn, pr["id"], pr["prize_type"])
                                if e["id"] not in absent_ids
                            ]
                            if not eligible:
                                conn.execute("ROLLBACK")
                                resp_data, resp_status = {"error": "ไม่มีผู้มีสิทธิ์เหลือให้จับใหม่แล้ว"}, 400
                            else:
                                replacement = secrets.choice(eligible)
                                ts = now_iso()
                                cur = conn.execute(
                                    """
                                    INSERT INTO winners (
                                        prize_id, participant_id, prize_name, prize_type,
                                        employee_id, full_name, position, department,
                                        photo_path, extra_data, won_at
                                    )
                                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                    """,
                                    (
                                        pr["id"],
                                        replacement["id"],
                                        pr["name"],
                                        pr["prize_type"],
                                        replacement["employee_id"],
                                        replacement["full_name"],
                                        replacement["position"],
                                        replacement["department"],
                                        replacement["photo_path"],
                                        json.dumps(replacement["extra_data"], ensure_ascii=False),
                                        ts,
                                    ),
                                )
                                new_wid = cur.lastrowid
                                conn.execute("COMMIT")
                                resp_data = {
                                    "status": "saved",
                                    "timestamp": ts,
                                    "absent_participant_id": old_w["participant_id"],
                                    "winner": {
                                        **replacement,
                                        "winner_id": new_wid,
                                        "prize_id": pr["id"],
                                        "prize_name": pr["name"],
                                        "prize_type": pr["prize_type"],
                                        "prize_image": pr["image_path"] or "",
                                        "won_at": ts,
                                    },
                                }
                                resp_status = 200
                    except Exception as e:
                        conn.execute("ROLLBACK")
                        resp_data, resp_status = {"error": str(e)}, 500
                    finally:
                        conn.close()
                finally:
                    DRAW_LOCK.release()
                return self._send_json(resp_data, status=resp_status)

            if path == "/api/participants/deduplicate":
                conn = get_db_connection()
                ts = now_iso()
                try:
                    won_ids = {r["participant_id"] for r in conn.execute("SELECT participant_id FROM winners").fetchall()}
                    rows = conn.execute("SELECT id, employee_id, full_name FROM participants ORDER BY id ASC").fetchall()
                    seen_names = set()
                    seen_emps = set()
                    to_delete = []
                    # Keep winners first, then earliest rows
                    ordered = sorted(rows, key=lambda r: (0 if r["id"] in won_ids else 1, r["id"]))
                    for r in ordered:
                        nm = (r["full_name"] or "").strip().lower()
                        em = (r["employee_id"] or "").strip()
                        is_dup = (nm and nm in seen_names) or (em and em in seen_emps)
                        if is_dup and r["id"] not in won_ids:
                            to_delete.append(r["id"])
                        else:
                            if nm:
                                seen_names.add(nm)
                            if em:
                                seen_emps.add(em)
                    if to_delete:
                        conn.execute(
                            f"DELETE FROM participants WHERE id IN ({','.join('?' for _ in to_delete)})",
                            to_delete,
                        )
                        conn.commit()
                    return self._send_json({"status": "saved", "deleted_duplicates": len(to_delete), "timestamp": ts})
                finally:
                    conn.close()

            if path == "/api/participants/clear":
                conn = get_db_connection()
                ts = now_iso()
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    cur = conn.execute("DELETE FROM participants")
                    deleted_count = cur.rowcount
                    conn.execute("COMMIT")
                    bump_data_rev()
                    return self._send_json({"status": "saved", "timestamp": ts, "deleted_participants": deleted_count})
                except Exception as e:
                    conn.execute("ROLLBACK")
                    return self._send_json({"error": str(e)}, status=500)
                finally:
                    conn.close()

            if path == "/api/prizes/clear":
                conn = get_db_connection()
                ts = now_iso()
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    cur = conn.execute("DELETE FROM prizes")
                    deleted_count = cur.rowcount
                    conn.execute("COMMIT")
                    bump_data_rev()
                    return self._send_json({"status": "saved", "timestamp": ts, "deleted_prizes": deleted_count})
                except Exception as e:
                    conn.execute("ROLLBACK")
                    return self._send_json({"error": str(e)}, status=500)
                finally:
                    conn.close()

            if path == "/api/history/clear":
                body = self._read_json_body()
                scope = body.get("scope", "all")
                conn = get_db_connection()
                ts = now_iso()
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    if scope == "normal":
                        cur = conn.execute("DELETE FROM winners WHERE prize_type = 'normal'")
                    elif scope == "grand":
                        cur = conn.execute("DELETE FROM winners WHERE prize_type = 'grand'")
                    else:
                        cur = conn.execute("DELETE FROM winners")
                    deleted_count = cur.rowcount
                    conn.execute("COMMIT")
                    bump_data_rev()
                    return self._send_json(
                        {
                            "status": "saved",
                            "timestamp": ts,
                            "deleted_winners": deleted_count,
                            "scope": scope,
                        }
                    )
                except Exception as e:
                    conn.execute("ROLLBACK")
                    return self._send_json({"error": str(e)}, status=500)
                finally:
                    conn.close()

            if path == "/api/backup/restore":
                body = self._read_json_body()
                conn = get_db_connection()
                ts = now_iso()
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    conn.execute("DELETE FROM winners")
                    conn.execute("DELETE FROM prizes")
                    conn.execute("DELETE FROM participants")
                    for p in body.get("participants", []):
                        conn.execute(
                            """
                            INSERT INTO participants (id, employee_id, full_name, position, department, photo_path, extra_data, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                p["id"],
                                p.get("employee_id", ""),
                                p["full_name"],
                                p.get("position", ""),
                                p.get("department", ""),
                                p.get("photo_path", ""),
                                p.get("extra_data", "{}"),
                                p.get("created_at", ts),
                                p.get("updated_at", ts),
                            ),
                        )
                    for pr in body.get("prizes", []):
                        conn.execute(
                            """
                            INSERT INTO prizes (id, name, prize_type, quantity, initial_quantity, image_path, sort_order, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                pr["id"],
                                pr["name"],
                                pr["prize_type"],
                                pr["quantity"],
                                pr.get("initial_quantity") or pr["quantity"],
                                pr.get("image_path", ""),
                                pr.get("sort_order", 0),
                                pr.get("created_at", ts),
                            ),
                        )
                    for w in body.get("winners", []):
                        conn.execute(
                            """
                            INSERT INTO winners (id, prize_id, participant_id, prize_name, prize_type, employee_id, full_name, position, department, photo_path, extra_data, status, claim_status, won_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                w["id"],
                                w["prize_id"],
                                w["participant_id"],
                                w["prize_name"],
                                w["prize_type"],
                                w.get("employee_id", ""),
                                w["full_name"],
                                w.get("position", ""),
                                w.get("department", ""),
                                w.get("photo_path", ""),
                                w.get("extra_data", "{}"),
                                w.get("status", "won"),
                                w.get("claim_status", "pending") or "pending",
                                w.get("won_at", ts),
                            ),
                        )
                    for k, v in (body.get("settings") or {}).items():
                        conn.execute(
                            "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                            (k, json.dumps(v, ensure_ascii=False)),
                        )
                    conn.execute("COMMIT")
                    bump_data_rev()
                    return self._send_json({"status": "saved", "timestamp": ts})
                except Exception as e:
                    conn.execute("ROLLBACK")
                    return self._send_json({"error": str(e)}, status=500)
                finally:
                    conn.close()

            return self.send_error(HTTPStatus.NOT_FOUND)
        except Exception as e:
            return self._send_json({"error": str(e)}, status=500)

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json_body()
            ts = now_iso()

            if path == "/api/settings":
                conn = get_db_connection()
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    for k, v in body.items():
                        if k in DEFAULT_SETTINGS:
                            conn.execute(
                                "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                                (k, json.dumps(v, ensure_ascii=False)),
                            )
                    conn.execute("COMMIT")
                    return self._send_json({"settings": get_all_settings(conn), "status": "saved", "timestamp": ts})
                except Exception as e:
                    conn.execute("ROLLBACK")
                    return self._send_json({"error": str(e)}, status=500)
                finally:
                    conn.close()

            if path.startswith("/api/participants/"):
                pid = int(path.split("/")[-1])
                full_name = (body.get("full_name") or "").strip()
                if not full_name:
                    return self._send_json({"error": "กรุณาระบุชื่อ-นามสกุล"}, status=400)
                emp_id = (body.get("employee_id") or "").strip()
                pos = (body.get("position") or "").strip()
                dept = (body.get("department") or "").strip()
                photo_path = (body.get("photo_path") or "").strip()
                if photo_path and photo_path.startswith(("http://", "https://")):
                    try:
                        photo_path = download_and_save_image(photo_path, category="avatars")
                    except Exception:
                        pass

                conn = get_db_connection()
                try:
                    if emp_id:
                        dup = conn.execute(
                            "SELECT id FROM participants WHERE employee_id = ? AND id != ?",
                            (emp_id, pid),
                        ).fetchone()
                        if dup:
                            return self._send_json(
                                {"error": f"รหัสพนักงาน '{emp_id}' ซ้ำกับผู้เข้าร่วมอื่น"}, status=409
                            )
                    conn.execute(
                        """
                        UPDATE participants
                        SET employee_id = ?, full_name = ?, position = ?, department = ?, photo_path = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (emp_id, full_name, pos, dept, photo_path, ts, pid),
                    )
                    row = conn.execute("SELECT * FROM participants WHERE id = ?", (pid,)).fetchone()
                    if not row:
                        return self._send_json({"error": "ไม่พบผู้เข้าร่วม"}, status=404)
                    return self._send_json({"participant": row_to_participant(row), "status": "saved", "timestamp": ts})
                finally:
                    conn.close()

            if path.startswith("/api/prizes/"):
                pr_id = int(path.split("/")[-1])
                name = (body.get("name") or "").strip()
                if not name:
                    return self._send_json({"error": "กรุณาระบุชื่อรางวัล"}, status=400)
                prize_type = body.get("prize_type", "normal")
                if prize_type not in ("normal", "grand"):
                    prize_type = "normal"
                quantity = max(1, int(body.get("quantity", 1)))
                image_path = (body.get("image_path") or "").strip()
                if image_path and image_path.startswith(("http://", "https://")):
                    try:
                        image_path = download_and_save_image(image_path, category="prizes")
                    except Exception:
                        pass

                conn = get_db_connection()
                try:
                    won_now = conn.execute(
                        "SELECT COUNT(*) FROM winners WHERE prize_id = ? AND COALESCE(status, 'won') = 'won'", (pr_id,)
                    ).fetchone()[0]
                    quantity = max(quantity, won_now, 1)
                    conn.execute(
                        "UPDATE prizes SET name = ?, prize_type = ?, quantity = ?, image_path = ? WHERE id = ?",
                        (name, prize_type, quantity, image_path, pr_id),
                    )
                    # keep "initial" in sync if the back office lowers the quantity below the original
                    conn.execute(
                        "UPDATE prizes SET initial_quantity = quantity WHERE id = ? AND (initial_quantity IS NULL OR initial_quantity > quantity)",
                        (pr_id,),
                    )
                finally:
                    conn.close()
                refresh_remote_prize_snapshot()
                bump_data_rev()
                return self._send_json({"status": "saved", "timestamp": ts, "quantity": quantity})

            return self.send_error(HTTPStatus.NOT_FOUND)
        except Exception as e:
            return self._send_json({"error": str(e)}, status=500)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            conn = get_db_connection()
            ts = now_iso()
            try:
                if path.startswith("/api/participants/"):
                    pid = int(path.split("/")[-1])
                    conn.execute("DELETE FROM participants WHERE id = ?", (pid,))
                    bump_data_rev()
                    return self._send_json({"status": "saved", "timestamp": ts})
                if path.startswith("/api/prizes/"):
                    pr_id = int(path.split("/")[-1])
                    conn.execute("DELETE FROM prizes WHERE id = ?", (pr_id,))
                    bump_data_rev()
                    return self._send_json({"status": "saved", "timestamp": ts})
                if path.startswith("/api/winners/"):
                    wid = int(path.split("/")[-1])
                    row = conn.execute("SELECT id, participant_id, full_name FROM winners WHERE id = ?", (wid,)).fetchone()
                    if not row:
                        return self._send_json({"error": "ไม่พบรายการผู้ชนะ"}, status=404)
                    conn.execute("DELETE FROM winners WHERE id = ?", (wid,))
                    conn.commit()
                    refresh_remote_prize_snapshot()
                    bump_data_rev()
                    return self._send_json({
                        "status": "saved",
                        "timestamp": ts,
                        "participant_id": row["participant_id"],
                        "full_name": row["full_name"],
                    })
                return self.send_error(HTTPStatus.NOT_FOUND)
            finally:
                conn.close()
        except Exception as e:
            return self._send_json({"error": str(e)}, status=500)


def run_server(host: str = "0.0.0.0", port: int = 8080) -> None:
    init_db()
    threading.Thread(target=_gs_autosync_worker, daemon=True).start()
    server = ThreadingHTTPServer((host, port), LuckyDrawHandler)
    print(f"New Year Lucky Draw Server running at http://{host}:{port}")
    server.serve_forever()


if __name__ == "__main__":
    import argparse

    default_port = int(os.environ.get("PORT", 8080))
    default_host = os.environ.get("HOST", "0.0.0.0")
    parser = argparse.ArgumentParser(description="New Year Lucky Draw Web Application")
    parser.add_argument("--host", default=default_host)
    parser.add_argument("--port", type=int, default=default_port)
    args = parser.parse_args()
    run_server(args.host, args.port)
