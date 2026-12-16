#!/usr/bin/env python3
"""
QuestLog — локальная платформа управления задачами (в стиле Linear).
Работает одинаково на Windows и Linux: Python + Flask + SQLite, открывается в браузере.

Запуск:
    python server.py
Затем открыть http://127.0.0.1:8420 в браузере.

Все данные хранятся локально в ~/.questlog/taskboard.db
Вложения — в ~/.questlog/attachments/
Документы проектов — в ~/.questlog/documents/<id доски>/

Доска — это проект: у неё есть описание, история обновлений и своё
хранилище документов (см. раздел «Проект: описание, обновления, документы»).
"""
import functools
import hashlib
import hmac
import io
import os
import re
import secrets
import sqlite3
import time
import urllib.parse
import urllib.request
import uuid
import html
import json
import zipfile
import mimetypes
import datetime
import calendar
import logging
import shutil
import sys
import tempfile
import threading
from pathlib import Path
from flask import Flask, request, jsonify, send_from_directory, send_file, g, abort
from backup import (
    AUTO_PREFIX,
    BACKUP_LOCK,
    MAX_BACKUP_BYTES,
    create_backup,
    restore_backup,
    start_backup_scheduler,
)

# ============================================================
# Paths & config
# ============================================================
_OLD_APP_DIR = os.path.join(os.path.expanduser("~"), ".taskboard")  # имя папки до переименования проекта в QuestLog
APP_DIR = os.environ.get("QUESTLOG_DATA_DIR") or os.path.join(os.path.expanduser("~"), ".questlog")
DB_PATH = os.path.join(APP_DIR, "taskboard.db")
ATTACH_DIR = os.path.join(APP_DIR, "attachments")
DOC_DIR = os.path.join(APP_DIR, "documents")
APP_EDITION = os.environ.get("QUESTLOG_EDITION", "personal").strip().lower()
if APP_EDITION not in {"personal", "corporate"}:
    raise RuntimeError("QUESTLOG_EDITION должен быть personal или corporate")


def resource_path(*parts):
    """Путь к файлам приложения.

    При сборке в один файл (PyInstaller) исходники распаковываются во
    временную папку, и __file__ указывает именно туда — поэтому сначала
    пробуем sys._MEIPASS, и только потом каталог рядом с модулем.
    """
    import sys
    base = getattr(sys, "_MEIPASS", None) or os.path.dirname(os.path.abspath(__file__))
    return os.path.join(base, *parts)


STATIC_DIR = resource_path("static")


def app_version():
    """Номер версии из файла VERSION.

    Нужен для двух вещей: показать в подвале, какая сборка запущена, и
    позже — сравнивать её с последней выпущенной. Файл читается через
    resource_path, иначе в сборке PyInstaller он остался бы запечатанным
    внутрь и не нашёлся.
    """
    try:
        with open(resource_path("VERSION"), encoding="utf-8") as fh:
            return fh.read().strip() or "0.0.0"
    except OSError:
        return "0.0.0"


APP_VERSION = app_version()

# Откуда берём обновления: пустая строка отключает проверку совсем.
# Переопределяется переменной окружения: пригодится и для форков, и для
# проверки самой проверки на репозитории с настоящими релизами.
UPDATE_REPO = os.environ.get("QUESTLOG_UPDATE_REPO", "Arthur3web/QuestLog")
# Проверять чаще смысла нет: публичный API GitHub без ключа отдаёт
# 60 запросов в час с одного адреса, а каждый запуск программы должен
# съедать из этого счётчика поменьше.
UPDATE_CACHE_TTL = 6 * 60 * 60

# Почему в прошлый раз не нашлось релиза. В интерфейс это не попадает:
# человеку незачем знать про лимиты GitHub, но при разборе «почему не
# предложило обновление» причина обязана быть видна.
LAST_UPDATE_ERROR = ""


def version_tuple(stamp):
    """"1.10.2" -> (1, 10, 2). Неразобранное считаем нулём."""
    parts = []
    for chunk in str(stamp).strip().lstrip("vV").split("."):
        digits = "".join(ch for ch in chunk if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple((parts + [0, 0, 0])[:3])


def fetch_latest_release(timeout=5):
    """Последний выпуск на GitHub: {"version", "url"}. None — если сети нет.

    Приложение работает локально, поэтому отсутствие сети — обычное дело
    (авиарежим, чужой компьютер), а не ошибка: вызывающий молча останется
    на текущей версии. Чужой репозиторий или приватный даёт 404, и это
    стоит различать, поэтому причина пишется в LAST_UPDATE_ERROR.

    Видят только публичные релизы: без ключа API приватный репозиторий
    выглядит как несуществующий.
    """
    global LAST_UPDATE_ERROR
    LAST_UPDATE_ERROR = ""
    if not UPDATE_REPO:
        LAST_UPDATE_ERROR = "проверка обновлений выключена"
        return None
    url = f"https://api.github.com/repos/{UPDATE_REPO}/releases/latest"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "QuestLog",
            "Accept": "application/vnd.github+json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8"))
    except Exception as exc:
        LAST_UPDATE_ERROR = f"{type(exc).__name__}: {exc}"
        return None
    tag = str(data.get("tag_name") or "").strip()
    if not tag:
        LAST_UPDATE_ERROR = "в ответе нет tag_name"
        return None
    return {"version": tag.lstrip("vV"), "url": data.get("html_url") or ""}


_update_cache = {"at": 0.0, "payload": None}


def _static_css():
    """Содержимое style.css — для отчёта, который открывают без сервера."""
    with open(os.path.join(STATIC_DIR, "style.css"), encoding="utf-8") as fh:
        return fh.read()
MAX_UPLOAD_MB = 25
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
BACKUP_DIR = os.path.join(APP_DIR, "backups")
MAX_PROJECT_DESC_CHARS = 5000
# Сколько событий отдаём в панель проекта. Лента растёт безгранично,
# но подгружать её целиком при каждом открытии не нужно.
EVENT_LIMIT = 200

if not os.environ.get("QUESTLOG_DATA_DIR") and os.path.isdir(_OLD_APP_DIR) and not os.path.exists(APP_DIR):
    # Одноразовая миграция данных из старой папки ~/.taskboard в ~/.questlog.
    os.rename(_OLD_APP_DIR, APP_DIR)

os.makedirs(APP_DIR, exist_ok=True)
os.makedirs(ATTACH_DIR, exist_ok=True)
os.makedirs(DOC_DIR, exist_ok=True)

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = MAX_BACKUP_BYTES + 1024 * 1024

# Приложение живёт на петлевом адресе и не должно отвечать чужому домену:
# иначе страница, чей DNS указывает на 127.0.0.1 (DNS rebinding), читала бы
# базу как «свой» сайт. Если приложение открывают через туннель, его домен
# перечисляют в QUESTLOG_ALLOWED_HOSTS через запятую.
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "[::1]"}
ALLOWED_HOSTS = LOOPBACK_HOSTS | {
    item.strip().lower()
    for item in os.environ.get("QUESTLOG_ALLOWED_HOSTS", "").split(",")
    if item.strip()
}
MUTATING_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


def _host_without_port():
    """Хост запроса без порта: [::1]:8420 → [::1], 127.0.0.1:8420 → 127.0.0.1."""
    host = (request.host or "").strip().lower()
    if host.startswith("["):
        return host.split("]")[0] + "]"
    return host.rsplit(":", 1)[0]


def _is_same_origin():
    """Запрос пришёл со страницы этого же сервера, а не с чужого сайта.

    Браузер присылает Sec-Fetch-Site у всех запросов, Origin — у
    POST/PUT/DELETE, Referer — как запасной вариант. Запросы без этих
    заголовков (curl, тесты, встроенное окно, где браузер их не шлёт)
    считаем своими: из чужой страницы такие заголовки не подделать,
    а лишние отказы ломали бы обычные сценарии.
    """
    site = (request.headers.get("Sec-Fetch-Site") or "").lower()
    if site and site not in ("same-origin", "none"):
        return False
    host = (request.host or "").lower()
    origin = request.headers.get("Origin")
    if origin:
        return urllib.parse.urlsplit(origin).netloc.lower() == host
    referer = request.headers.get("Referer")
    if referer:
        return urllib.parse.urlsplit(referer).netloc.lower() == host
    return True


@app.before_request
def guard_local_requests():
    """Принимать запросы только со своего адреса.

    Без этой проверки любая открытая в браузере страница могла бы
    отправить форму на 127.0.0.1 и, например, восстановить базу из
    своего архива: CORS такие POST-запросы не останавливает.
    """
    if _host_without_port() not in ALLOWED_HOSTS:
        return jsonify({"error": "Запрос по чужому адресу отклонён"}), 403
    if request.method in MUTATING_METHODS and not _is_same_origin():
        return jsonify({"error": "Запрос с другого сайта отклонён"}), 403
    return None


@app.before_request
def enforce_personal_edition():
    if APP_EDITION != "personal":
        return None

    path = request.path
    if path in {
        "/api/auth/register",
        "/api/auth/login",
        "/api/auth/logout",
        "/api/auth/password",
    }:
        return jsonify({"error": "В Personal не используется вход по аккаунту"}), 404
    if path.startswith((
        "/api/admin/users",
        "/api/admin/security-events",
        "/api/admin/superadmin/transfer",
        "/api/board-invites/",
        "/public/docs/",
    )) or path == "/api/update":
        return jsonify({"error": "Функция доступна только в корпоративной версии"}), 404

    parts = path.strip("/").split("/")
    if (
        len(parts) >= 4
        and parts[:2] == ["api", "boards"]
        and parts[2].isdigit()
        and parts[3] in {"members", "invites", "sharing"}
    ):
        return jsonify({"error": "Функция доступна только в корпоративной версии"}), 404
    return None


# Корпоративные маршруты входа и проверки версии доступны без сессии.
# Personal блокирует внутренний вход, а статус возвращает локальный профиль.
PUBLIC_PATHS = {
    "/",
    "/api/health",
    "/api/update",
    "/api/auth/status",
    "/api/auth/register",
    "/api/auth/login",
    "/api/auth/logout",
}
PUBLIC_PREFIXES = ("/static/", "/public/")


@app.before_request
def require_authentication():
    """Проверить сессию Corporate; Personal подставляет локальный профиль.

    Проверка домена и Origin остаётся первой линией (она отсекает чужую
    страницу ещё до проверки сессии), но паролем больше нельзя
    пренебрегать: без неё туннель на 127.0.0.1 открывал бы базу всем.
    """
    path = request.path
    if (
        request.method == "OPTIONS"
        or path in PUBLIC_PATHS
        or path.startswith(PUBLIC_PREFIXES)
    ):
        return None
    if current_user() is not None:
        return None
    return jsonify({"error": "Требуется вход"}), 401


@app.before_request
def limit_request_body():
    limit = MAX_BACKUP_BYTES if request.endpoint == "restore_backup_api" else MAX_UPLOAD_BYTES
    request.max_content_length = limit
    if request.content_length is None:
        return None
    if request.content_length > limit:
        return jsonify({"error": "Размер загружаемого файла превышает допустимый"}), 413
    return None


@app.errorhandler(413)
def request_too_large(_error):
    return jsonify({"error": "Размер запроса превышает допустимый"}), 413


@app.before_request
def serialize_mutations_with_backups():
    if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
        BACKUP_LOCK.acquire()
        g.backup_lock_acquired = True


@app.after_request
def release_mutation_lock(response):
    if g.pop("backup_lock_acquired", False):
        BACKUP_LOCK.release()
    return response


DEFAULT_COLUMNS = ["Бэклог", "Todo", "In Progress", "Done", "Cancelled"]
DEFAULT_COLORS = ["#6E56CF", "#E8590C", "#2F9E44", "#1971C2", "#C2255C", "#0CA678"]

# Человеческие названия полей задачи — для ленты событий («изменено:
# приоритет, срок»), чтобы там не торчали английские ключи.
PRIORITY_LABELS = {"high": "Высокий", "medium": "Средний", "normal": "Обычный", "low": "Низкий"}

# Темы оформления приложения: их же принимает страница отчёта через ?theme=.
THEMES = ("retro", "poster")

# Сколько дней без движения считать зависанием.
STUCK_STALE_DAYS = 14

# Страховка перед миграцией схемы: снимок базы и проверка целостности.
PRE_MIGRATE_PREFIX = "questlog-pre-migrate-"
PRE_MIGRATE_RETENTION = 7


class DatabaseStartupError(RuntimeError):
    """База не прошла проверку или обновление — сервер не запускаем."""

# Правила просмотра файлов — один источник для сервера и браузера.
# static/file-preview-rules.json читает и file-preview.js, поэтому списки
# расширений и предел текста не могут разойтись между ними.
with open(os.path.join(STATIC_DIR, "file-preview-rules.json"), encoding="utf-8") as _rules_file:
    FILE_PREVIEW_RULES = json.load(_rules_file)
MAX_TEXT_DOCUMENT_BYTES = FILE_PREVIEW_RULES["max_text_bytes"]
FILE_PREVIEW_EXTENSIONS = {
    extension.lower(): kind
    for kind, extensions in FILE_PREVIEW_RULES["extensions"].items()
    for extension in extensions
}

FIELD_LABELS = {
    "title": "название",
    "description": "описание",
    "priority": "приоритет",
    "due_date": "срок",
    "assignee_id": "исполнитель",
    "tags": "теги",
}


def now_iso():
    return datetime.datetime.now().isoformat(timespec="seconds")


def same_value(old, new):
    """Сравнение значения из колонки с пришедшим из формы: NULL и пустая строка — одно и то же."""
    if old is None:
        old = ""
    if new is None:
        new = ""
    return str(old) == str(new)


def valid_due_date(value):
    value = (value or "").strip()
    if not value:
        return ""
    try:
        datetime.date.fromisoformat(value)
    except ValueError:
        return None
    return value


RECURRENCE_INTERVALS = {"none", "daily", "weekly", "monthly"}


def next_recurrence_due_date(due_date, recurrence, recurrence_day=None):
    if not due_date:
        return ""
    due = datetime.date.fromisoformat(due_date)
    if recurrence == "daily":
        next_due = due + datetime.timedelta(days=1)
    elif recurrence == "weekly":
        next_due = due + datetime.timedelta(days=7)
    elif recurrence == "monthly":
        month_index = due.year * 12 + due.month
        year, month = divmod(month_index, 12)
        day = min(recurrence_day or due.day, calendar.monthrange(year, month + 1)[1])
        next_due = datetime.date(year, month + 1, day)
    else:
        return ""
    return next_due.isoformat()


# ============================================================
# Миграции
# ============================================================
# Схема создаётся через CREATE TABLE IF NOT EXISTS, а новые колонки
# существующих таблиц добавляются через _ensure_column: иначе база,
# созданная прошлой версией, осталась бы без них, а ALTER на каждом
# старте падал бы с «duplicate column name».
def _ensure_column(conn, table, column, ddl):
    existing = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    if column not in existing:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {ddl}")


def migrate_db(conn):
    """Приводит схему к текущему виду: доска становится проектом."""
    conn.row_factory = sqlite3.Row
    _ensure_column(conn, "users", "email", "email TEXT")
    _ensure_column(conn, "users", "password_hash", "password_hash TEXT NOT NULL DEFAULT ''")
    _ensure_column(conn, "users", "role", "role TEXT NOT NULL DEFAULT 'member'")
    _ensure_column(conn, "users", "is_active", "is_active INTEGER NOT NULL DEFAULT 1")
    _ensure_column(conn, "users", "last_login_at", "last_login_at TEXT")
    had_approval = "approved_at" in {
        r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()
    }
    _ensure_column(conn, "users", "approved_at", "approved_at TEXT")
    if not had_approval:
        # До заявок каждая учётная запись с паролем уже имела доступ.
        conn.execute("UPDATE users SET approved_at = created_at WHERE password_hash != ''")
    _ensure_column(conn, "boards", "description", "description TEXT NOT NULL DEFAULT ''")
    _ensure_column(conn, "boards", "docs_public", "docs_public INTEGER NOT NULL DEFAULT 0")
    _ensure_column(conn, "boards", "public_token", "public_token TEXT")
    _ensure_column(conn, "boards", "archived_at", "archived_at TEXT")
    _ensure_column(
        conn, "boards", "owner_id",
        "owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL",
    )
    _ensure_column(
        conn, "boards", "visibility",
        "visibility TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'private'))",
    )
    _ensure_column(conn, "tasks", "recurrence", "recurrence TEXT NOT NULL DEFAULT 'none'")
    _ensure_column(conn, "tasks", "recurrence_day", "recurrence_day INTEGER")
    existing_superadmins = conn.execute(
        """SELECT id, is_active, approved_at FROM users
           WHERE role='superadmin' ORDER BY id"""
    ).fetchall()
    active_superadmin = next(
        (
            row for row in existing_superadmins
            if row["is_active"] and row["approved_at"] is not None
        ),
        None,
    )
    keep_superadmin_id = active_superadmin["id"] if active_superadmin else None
    if keep_superadmin_id is None and not existing_superadmins:
        initial_admin = conn.execute(
            """SELECT id FROM users
               WHERE role='admin' AND is_active=1 AND approved_at IS NOT NULL
               ORDER BY id LIMIT 1"""
        ).fetchone()
        if initial_admin:
            keep_superadmin_id = initial_admin["id"]
    for row in existing_superadmins:
        if row["id"] == keep_superadmin_id:
            continue
        fallback_role = (
            "admin" if row["is_active"] and row["approved_at"] is not None else "member"
        )
        conn.execute(
            "UPDATE users SET role=? WHERE id=?",
            (fallback_role, row["id"]),
        )
    if keep_superadmin_id is not None and not any(
        row["id"] == keep_superadmin_id for row in existing_superadmins
    ):
        conn.execute(
            "UPDATE users SET role='superadmin' WHERE id=?",
            (keep_superadmin_id,),
        )
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS task_dependencies (
            blocked_task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            blocker_task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            PRIMARY KEY (blocked_task_id, blocker_task_id),
            CHECK (blocked_task_id != blocker_task_id)
        );
        CREATE INDEX IF NOT EXISTS idx_task_dependencies_blocker
            ON task_dependencies(blocker_task_id, blocked_task_id);
        CREATE TABLE IF NOT EXISTS recurring_task_links (
            source_task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
            next_task_id INTEGER UNIQUE REFERENCES tasks(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS task_templates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            name TEXT NOT NULL COLLATE NOCASE,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            priority TEXT NOT NULL DEFAULT 'normal',
            assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            tags TEXT NOT NULL DEFAULT '',
            recurrence TEXT NOT NULL DEFAULT 'none',
            recurrence_day INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (board_id, name)
        );
        CREATE TABLE IF NOT EXISTS task_template_subtasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            template_id INTEGER NOT NULL REFERENCES task_templates(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            position INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
            ON users(email) WHERE email IS NOT NULL;
        CREATE TABLE IF NOT EXISTS auth_sessions (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
        CREATE TABLE IF NOT EXISTS security_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            actor_user_id INTEGER NOT NULL,
            target_user_id INTEGER,
            kind TEXT NOT NULL,
            details TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_security_events_created
            ON security_events(created_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS board_memberships (
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            granted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (board_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_board_memberships_user
            ON board_memberships(user_id, board_id);
        CREATE TABLE IF NOT EXISTS board_invites (
            token_hash TEXT PRIMARY KEY,
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_board_invites_board
            ON board_invites(board_id, expires_at);
        """
    )
    conn.execute(
        """CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_superadmin
           ON users(role) WHERE role='superadmin'"""
    )


# ============================================================
# DB helpers
# ============================================================
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA foreign_keys = ON")
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def latest_backup_path():
    """Путь к самой свежей ZIP-копии в папке резервных копий."""
    try:
        backups = [
            path for path in Path(BACKUP_DIR).glob("*.zip") if path.is_file()
        ]
        if not backups:
            return ""
        latest = max(
            backups, key=lambda path: (path.stat().st_mtime_ns, path.name)
        )
        return str(latest)
    except OSError:
        return ""


def _startup_error(reason):
    latest = latest_backup_path()
    hint = (
        f"Последняя копия: {latest}"
        if latest else "Готовых резервных копий пока нет."
    )
    return DatabaseStartupError(
        f"{reason}. Сервер не запущен.\n{hint}"
    )


def _database_quick_check():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    try:
        row = conn.execute("PRAGMA quick_check").fetchone()
        return row[0] if row else ""
    finally:
        conn.close()


def _assert_database_quick_check():
    try:
        result = _database_quick_check()
    except sqlite3.Error as exc:
        raise _startup_error(
            f"Не удалось проверить базу (PRAGMA quick_check): {exc}"
        ) from exc
    if result != "ok":
        raise _startup_error(
            f"База повреждена (PRAGMA quick_check: {result or 'нет ответа'})"
        )


def _snapshot_before_migration():
    """Дешёвый снимок только базы через SQLite backup, последние 7."""
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    backup_dir = Path(BACKUP_DIR)
    destination = backup_dir / f"{PRE_MIGRATE_PREFIX}{stamp}.db"
    temporary = destination.with_suffix(".db.tmp")
    backup_dir.mkdir(parents=True, exist_ok=True)
    try:
        source = sqlite3.connect(DB_PATH, timeout=10)
        try:
            target = sqlite3.connect(str(temporary))
            try:
                source.backup(target)
            finally:
                target.close()
        finally:
            source.close()
        os.replace(temporary, destination)
    except (OSError, sqlite3.Error) as exc:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise _startup_error(
            f"Не удалось сделать снимок базы перед миграцией: {exc}"
        ) from exc

    try:
        snapshots = sorted(
            backup_dir.glob(f"{PRE_MIGRATE_PREFIX}*.db"),
            key=lambda path: (path.stat().st_mtime_ns, path.name),
            reverse=True,
        )
        for stale in snapshots[PRE_MIGRATE_RETENTION:]:
            try:
                stale.unlink()
            except OSError:
                pass
    except OSError:
        pass


def _init_db_impl():
    has_database = os.path.exists(DB_PATH) and os.path.getsize(DB_PATH) > 0
    if has_database:
        _assert_database_quick_check()
        _snapshot_before_migration()

    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    step = "создать схему базы"
    try:
        conn.executescript(
            """
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT '#6E56CF',
            created_at TEXT NOT NULL,
            email TEXT,
            password_hash TEXT NOT NULL DEFAULT '',
            role TEXT NOT NULL DEFAULT 'member',
            is_active INTEGER NOT NULL DEFAULT 1,
            last_login_at TEXT,
            approved_at TEXT
        );

        CREATE TABLE IF NOT EXISTS boards (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS columns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            position INTEGER NOT NULL,
            is_done_state INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            column_id INTEGER NOT NULL REFERENCES columns(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            priority TEXT NOT NULL DEFAULT 'normal',
            assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            tags TEXT NOT NULL DEFAULT '',
            due_date TEXT NOT NULL DEFAULT '',
            recurrence TEXT NOT NULL DEFAULT 'none',
            recurrence_day INTEGER,
            position INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            text TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS attachments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            filename TEXT NOT NULL,
            stored_name TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            uploaded_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS subtasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            done INTEGER NOT NULL DEFAULT 0,
            position INTEGER NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS time_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            description TEXT NOT NULL DEFAULT '',
            started_at TEXT NOT NULL,
            stopped_at TEXT,
            duration_seconds INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );

        -- История обновлений проекта: заголовок, текст и дата записи.
        -- Автор — обычный участник из users, отдельной системы прав
        -- в приложении нет и не появилось.
        CREATE TABLE IF NOT EXISTS project_updates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            title TEXT NOT NULL,
            text TEXT NOT NULL DEFAULT '',
            entry_date TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Хранилище документов проекта. stored_name — имя файла на диске
        -- (случайное), filename — то, что видит пользователь.
        CREATE TABLE IF NOT EXISTS project_documents (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            filename TEXT NOT NULL,
            stored_name TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_project_updates_board
            ON project_updates(board_id, entry_date);

        -- Лента событий проекта: кто что сделал и когда. Событие пишется
        -- в той же транзакции, что и изменение в базе, поэтому ошибка
        -- записи откатывает и изменение.
        CREATE TABLE IF NOT EXISTS project_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_project_documents_board
            ON project_documents(board_id);

        CREATE INDEX IF NOT EXISTS idx_project_events_board
            ON project_events(board_id, id);
            """
        )
        step = "обновить базу"
        migrate_db(conn)
        conn.commit()
        step = "заполнить базу"

        # Seed default user, board, columns on first run
        cur = conn.execute("SELECT COUNT(*) c FROM users")
        if cur.fetchone()["c"] == 0:
            conn.execute(
                "INSERT INTO users (name, color, created_at) VALUES (?,?,?)",
                ("Я", DEFAULT_COLORS[0], now_iso()),
            )

        cur = conn.execute("SELECT COUNT(*) c FROM boards")
        if cur.fetchone()["c"] == 0:
            cur = conn.execute(
                "INSERT INTO boards (name, created_at) VALUES (?,?)",
                ("Моя доска", now_iso()),
            )
            board_id = cur.lastrowid
            for i, name in enumerate(DEFAULT_COLUMNS):
                conn.execute(
                    "INSERT INTO columns (board_id, name, position, is_done_state) VALUES (?,?,?,?)",
                    (board_id, name, i, 1 if name in ("Done", "Cancelled") else 0),
                )
        conn.commit()
    except Exception as exc:
        conn.rollback()
        raise _startup_error(
            f"Не удалось {step}: {exc}"
        ) from exc
    finally:
        conn.close()


def init_db():
    """Старт базы: любая ошибка — DatabaseStartupError с путём к копии."""
    try:
        _init_db_impl()
    except DatabaseStartupError:
        raise
    except Exception as exc:
        raise _startup_error(
            f"Не удалось подготовить базу: {exc}"
        ) from exc


# ============================================================
# Serializers
# ============================================================
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def safe_color(value, fallback=None):
    """Цвет только в виде #rrggbb: он попадает в style="background:…" и
    иначе мог бы вырваться из атрибута в разметку."""
    match = HEX_COLOR_RE.match((value or "").strip())
    if match:
        return match.group(0).lower()
    return fallback or DEFAULT_COLORS[0]


def user_dict(row):
    return {"id": row["id"], "name": row["name"], "color": safe_color(row["color"])}


def account_dict(row):
    """Учётная запись целиком — только для суперадминистратора."""
    return {
        "id": row["id"],
        "name": row["name"],
        "email": row["email"] or "",
        "color": safe_color(row["color"]),
        "role": row["role"],
        "is_active": bool(row["is_active"]),
        "is_pending": not row["approved_at"],
        "created_at": row["created_at"],
        "last_login_at": row["last_login_at"],
    }


def auth_user_dict(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "email": row["email"] or "",
        "color": safe_color(row["color"]),
        "role": row["role"],
    }


def task_dict(row, comments_count=0, attachments_count=0, subtasks_total=0, subtasks_done=0, time_spent_seconds=0, timer_running=False):
    return {
        "id": row["id"],
        "board_id": row["board_id"],
        "column_id": row["column_id"],
        "title": row["title"],
        "description": row["description"],
        "priority": row["priority"],
        "assignee_id": row["assignee_id"],
        "tags": [t for t in row["tags"].split(",") if t],
        "due_date": row["due_date"],
        "recurrence": row["recurrence"],
        "position": row["position"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "comments_count": comments_count,
        "attachments_count": attachments_count,
        "subtasks_total": subtasks_total,
        "subtasks_done": subtasks_done,
        "time_spent_seconds": time_spent_seconds,
        "timer_running": timer_running,
    }


def subtask_dict(row):
    return {
        "id": row["id"],
        "task_id": row["task_id"],
        "title": row["title"],
        "done": bool(row["done"]),
        "position": row["position"],
        "created_at": row["created_at"],
    }


def comment_dict(row):
    return {
        "id": row["id"],
        "task_id": row["task_id"],
        "user_id": row["user_id"],
        "text": row["text"],
        "created_at": row["created_at"],
    }


def attachment_dict(row):
    return {
        "id": row["id"],
        "task_id": row["task_id"],
        "filename": row["filename"],
        "size_bytes": row["size_bytes"],
        "uploaded_at": row["uploaded_at"],
    }


def time_entry_dict(row):
    return {
        "id": row["id"],
        "task_id": row["task_id"],
        "user_id": row["user_id"],
        "description": row["description"],
        "started_at": row["started_at"],
        "stopped_at": row["stopped_at"],
        "duration_seconds": row["duration_seconds"],
        "created_at": row["created_at"],
    }


# ------------------------------------------------------------
# Проект: доска + её описание, обновления и документы
# ------------------------------------------------------------
def project_dict(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"],
        "docs_public": bool(row["docs_public"]),
        "public_token": row["public_token"],
        "created_at": row["created_at"],
        "owner_id": row["owner_id"],
        "visibility": row["visibility"],
    }


def project_update_dict(row):
    return {
        "id": row["id"],
        "board_id": row["board_id"],
        "user_id": row["user_id"],
        "title": row["title"],
        "text": row["text"],
        "entry_date": row["entry_date"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


# Типы, которые умеет показать встроенный просмотрщик приложения,
# заданы в static/file-preview-rules.json. HTML и SVG в списке есть,
# но выполняться в странице приложения не могут: клиент показывает
# HTML текстом (textContent), а SVG — картинкой в <img>, где скрипты
# не запускаются. Во фрейм их не встраивают, и ?inline=1 ниже
# разрешён только для PDF.
def document_preview_kind(filename):
    name = os.path.basename(filename or "")
    stem, dot, extension = name.rpartition(".")
    if not dot:
        return None
    return FILE_PREVIEW_EXTENSIONS.get(extension.lower())


def project_document_dict(row):
    return {
        "id": row["id"],
        "board_id": row["board_id"],
        "filename": row["filename"],
        "size_bytes": row["size_bytes"],
        "preview": document_preview_kind(row["filename"]),
        "mime": mimetypes.guess_type(row["filename"])[0] or "application/octet-stream",
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def event_dict(row):
    return {
        "id": row["id"],
        "board_id": row["board_id"],
        "user_id": row["user_id"],
        "kind": row["kind"],
        "text": row["text"],
        "created_at": row["created_at"],
    }


def actor_id():
    """Кто выполняет изменение — вошедшая учётная запись.

    Раньше автор события приходил заголовком от фронтенда, но с входом
    по паролю подпись нельзя брать у клиента: её подставляет сервер.
    """
    user = current_user()
    return user["id"] if user else None


def log_event(board_id, kind, text, db=None):
    """Запись в ленту событий в той же транзакции, что и изменение.

    Соединение передаётся явно, чтобы вызывающий код не коммитил изменение
    до записи события: иначе лента может разойтись с данными. Ошибки не
    проглатываются — откат делает вызывающий код вместе со всей транзакцией.
    """
    if not board_id:
        return
    (db or get_db()).execute(
        "INSERT INTO project_events (board_id, user_id, kind, text, created_at) VALUES (?,?,?,?,?)",
        (board_id, actor_id(), kind, text, now_iso()),
    )


def log_security_event(db, kind, target_user_id=None, details=""):
    user = current_user()
    db.execute(
        """INSERT INTO security_events
           (actor_user_id, target_user_id, kind, details, created_at)
           VALUES (?,?,?,?,?)""",
        (user["id"], target_user_id, kind, details, now_iso()),
    )


def document_dir(board_id):
    """Папка документов проекта — физически привязана к конкретной доске."""
    path = os.path.join(DOC_DIR, str(board_id))
    os.makedirs(path, exist_ok=True)
    return path


def safe_document_name(name):
    """Имя файла без пути и управляющих символов — им же заполняем ZIP."""
    cleaned = (name or "").replace("\\", "/").split("/")[-1]
    cleaned = "".join(ch for ch in cleaned if ch.isprintable() and ch not in '<>:"|?*')
    cleaned = cleaned.strip().strip(".")
    return cleaned[:180]


def unique_archive_name(name, taken):
    """Два файла могут называться одинаково — второй получит суффикс."""
    if name not in taken:
        taken.add(name)
        return name
    stem, dot, ext = name.rpartition(".")
    index = 2
    while True:
        candidate = f"{stem} ({index}){dot}{ext}" if dot else f"{name} ({index})"
        if candidate not in taken:
            taken.add(candidate)
            return candidate
        index += 1


# ============================================================
# Static frontend
# ============================================================
@app.route("/api/health")
def health():
    """Lightweight marker used by desktop.py to detect a running instance."""
    return jsonify(
        {"ok": True, "app": "QuestLog", "edition": APP_EDITION, "version": APP_VERSION}
    )


@app.route("/api/update")
def check_update():
    """"Есть ли новее меня" — для тихой подсказки в подвале.

    Ответ кэшируется на UPDATE_CACHE_TTL: программа запускается часто,
    а сеть и лимит GitHub — не наши. Ничего не скачиваем и не меняем:
    при новой версии в интерфейсе появляется ссылка на релиз.
    """
    now = time.time()
    cached = _update_cache["payload"]
    if cached is not None and now - _update_cache["at"] < UPDATE_CACHE_TTL:
        return jsonify(cached)

    payload = {"current": APP_VERSION, "available": False}
    latest = fetch_latest_release()
    if latest:
        payload["latest"] = latest["version"]
        payload["available"] = version_tuple(latest["version"]) > version_tuple(APP_VERSION)
        if payload["available"]:
            payload["url"] = latest["url"]
    elif LAST_UPDATE_ERROR:
        payload["error"] = LAST_UPDATE_ERROR
    _update_cache["at"] = now
    _update_cache["payload"] = payload
    return jsonify(payload)


@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/static/<path:path>")
def static_files(path):
    return send_from_directory(STATIC_DIR, path)


# ============================================================
# Вход и регистрация
# ============================================================
PASSWORD_MIN_LENGTH = 8
PASSWORD_MAX_LENGTH = 200
# Пароль хранится медленным хэшем с солью: утечка файла базы не выдаёт
# пароли как есть. PBKDF2 из стандартной библиотеки — без новых зависимостей.
PASSWORD_ITERATIONS = 240_000
SESSION_COOKIE = "ql_session"
SESSION_DAYS = 30
ROLES = ("admin", "member")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

# Перебор пароля: не больше пяти неудач за 15 минут на одну почту (для входа)
# и на одного пользователя (для смены пароля). Счётчики живут в памяти
# процесса: перезапуск приложения их обнуляет, зато они не растут в базе.
LOGIN_ATTEMPT_LIMIT = 5
# Бюджет на все попытки входа с одного адреса: поток разными почтами
# не должен давать лишних проверок пароля и вытеснять чужой счётчик.
LOGIN_ADDRESS_LIMIT = 30
PASSWORD_ATTEMPT_LIMIT = 5
# Регистрация тоже ограничена: заявка создаёт строку в базе и требует
# медленного хэширования, поэтому с одного адреса — не больше пяти за
# 15 минут, а всего ожидающих заявок — не больше двадцати.
REGISTRATION_ATTEMPT_LIMIT = 5
# Общий предел на все адреса: адрес из заголовков прокси можно подделать,
# поэтому частота заявок ограничена ещё и суммарно.
REGISTRATION_GLOBAL_LIMIT = 10
MAX_PENDING_USERS = 20
ATTEMPT_WINDOW_SECONDS = 15 * 60
# Предел ключей (почта, пользователь, адрес): чужие почты не должны
# копиться в памяти, поэтому старые ключи вытесняются.
MAX_TRACKED_ATTEMPTS = 500
# Последний рубеж против флуда нельзя вытеснить чужими ключами: иначе
# поток других запросов сбросил бы общий лимит регистрации.
PROTECTED_ATTEMPT_SLOTS = frozenset({("register-global", "all")})
_ATTEMPTS = {}
_ATTEMPTS_LOCK = threading.Lock()


def _recent_attempts(slot, now):
    """Попытки в текущем окне; вызывать только под _ATTEMPTS_LOCK."""
    return [
        moment
        for moment in _ATTEMPTS.get(slot, ())
        if now - moment < ATTEMPT_WINDOW_SECONDS
    ]


def _forget_old_slots(now):
    """Освободить место: сперва истёкшие, потом самые старые незащищённые."""
    expired = [
        slot
        for slot in _ATTEMPTS
        if slot not in PROTECTED_ATTEMPT_SLOTS and not _recent_attempts(slot, now)
    ]
    for slot in expired:
        del _ATTEMPTS[slot]
    while len(_ATTEMPTS) >= MAX_TRACKED_ATTEMPTS:
        candidates = [slot for slot in _ATTEMPTS if slot not in PROTECTED_ATTEMPT_SLOTS]
        if not candidates:
            return
        oldest = min(candidates, key=lambda slot: _ATTEMPTS[slot][-1])
        del _ATTEMPTS[oldest]


def _reserve_attempts(checks):
    """Атомарно занять попытку во всех слотах или ни в одном.

    checks — пары (slot, limit). Проверка и запись идут под одним локом:
    параллельные запросы не могут все пройти проверку до первой записи.
    Возвращает 0, если попытки учтены, иначе — сколько секунд ждать.
    Если исчерпан личный лимит, общий слот не тратится зря.
    """
    now = time.time()
    with _ATTEMPTS_LOCK:
        states = [(slot, limit, _recent_attempts(slot, now)) for slot, limit in checks]
        for slot, limit, times in states:
            if len(times) >= limit:
                _ATTEMPTS[slot] = times
                return max(1, int(ATTEMPT_WINDOW_SECONDS - (now - times[0])) + 1)
        for slot, _, times in states:
            if slot not in _ATTEMPTS and len(_ATTEMPTS) >= MAX_TRACKED_ATTEMPTS:
                _forget_old_slots(now)
            times.append(now)
            _ATTEMPTS[slot] = times
        return 0


def _reserve_attempt(slot, limit):
    """То же для одного слота — смена своего пароля."""
    return _reserve_attempts(((slot, limit),))


def _reset_attempts(slot):
    """Сбросить счётчик после успешной проверки пароля."""
    with _ATTEMPTS_LOCK:
        _ATTEMPTS.pop(slot, None)


def _client_address():
    """Адрес клиента для ограничения регистрации.

    За туннелем remote_addr — это прокси на 127.0.0.1, поэтому сначала
    смотрим заголовки прокси. Значение здесь — только ключ счётчика,
    а не решение о доступе; от подмены защищает общий предел заявок.
    """
    for header in ("CF-Connecting-IP", "X-Forwarded-For"):
        value = request.headers.get(header, "").split(",")[0].strip()
        if value:
            return value[:64]
    return request.remote_addr or "unknown"


def _too_many_attempts(action, seconds):
    minutes = (seconds + 59) // 60
    response = jsonify(
        {"error": f"Слишком много попыток {action}. Повторите через {minutes} мин."}
    )
    response.status_code = 429
    response.headers["Retry-After"] = str(seconds)
    return response


def hash_password(password):
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), bytes.fromhex(salt), PASSWORD_ITERATIONS
    ).hex()
    return f"pbkdf2_sha256${PASSWORD_ITERATIONS}${salt}${digest}"


def verify_password(password, stored):
    try:
        algorithm, iterations, salt, digest = (stored or "").split("$")
    except ValueError:
        return False
    if algorithm != "pbkdf2_sha256":
        return False
    try:
        expected = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), bytes.fromhex(salt), int(iterations)
        )
    except ValueError:
        return False
    return hmac.compare_digest(expected.hex(), digest)


def _hash_session_token(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def json_body():
    """Тело запроса как объект.

    Вход и регистрация открыты кому угодно: JSON-массив или строка вместо
    объекта не должны превращаться в 500 на вызове `.get`.
    """
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def text_field(data, key, strip=True):
    """Строка из тела запроса; не строка — пустая. Пароли не обрезаем."""
    value = data.get(key)
    if not isinstance(value, str):
        return ""
    return value.strip() if strip else value


def current_user():
    """Учётная запись текущего запроса; Personal использует локального владельца.

    Результат кэшируется в environ конкретного запроса, а не в g: g живёт
    вместе с контекстом приложения, и тестовый клиент, сохраняющий контекст,
    отдал бы следующий запрос с учёткой предыдущего.
    """
    if "questlog.user" in request.environ:
        return request.environ["questlog.user"]
    if APP_EDITION == "personal":
        user = _personal_owner()
        request.environ["questlog.user"] = user
        return user
    user = None
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        row = get_db().execute(
            """SELECT u.* FROM auth_sessions s JOIN users u ON u.id = s.user_id
               WHERE s.token_hash=? AND s.expires_at > ?""",
            (_hash_session_token(token), now_iso()),
        ).fetchone()
        if row and row["is_active"] and row["approved_at"]:
            user = row
    request.environ["questlog.user"] = user
    return user


def board_access(board_id, user=None, db=None):
    """Return whether the signed-in user can see this board."""
    user = user if user is not None else current_user()
    if user is None:
        return False
    db = db or get_db()
    board = db.execute(
        "SELECT id, owner_id, visibility, archived_at FROM boards WHERE id=?",
        (board_id,),
    ).fetchone()
    if not board:
        return False
    if user["role"] == "superadmin":
        return True
    if board["archived_at"] and not board_manager(board_id, user=user, db=db):
        return False
    if board["visibility"] == "shared" or board["owner_id"] == user["id"]:
        return True
    return db.execute(
        "SELECT 1 FROM board_memberships WHERE board_id=? AND user_id=?",
        (board_id, user["id"]),
    ).fetchone() is not None


def board_manager(board_id, user=None, db=None):
    """The owner, an admin with board access, or a super admin can manage it."""
    user = user if user is not None else current_user()
    if user is None:
        return False
    if user["role"] == "superadmin":
        return True
    db = db or get_db()
    board = db.execute(
        "SELECT owner_id, visibility FROM boards WHERE id=?", (board_id,)
    ).fetchone()
    if not board:
        return False
    if board["owner_id"] == user["id"]:
        return True
    if user["role"] != "admin":
        return False
    if board["visibility"] == "shared":
        return True
    return db.execute(
        "SELECT 1 FROM board_memberships WHERE board_id=? AND user_id=?",
        (board_id, user["id"]),
    ).fetchone() is not None


def accessible_board_rows(user=None, db=None):
    user = user if user is not None else current_user()
    db = db or get_db()
    if user and user["role"] == "superadmin":
        return db.execute(
            "SELECT id, name, archived_at, owner_id, visibility FROM boards ORDER BY id"
        ).fetchall()
    return db.execute(
        """SELECT DISTINCT b.id, b.name, b.archived_at, b.owner_id, b.visibility
             FROM boards b
             LEFT JOIN board_memberships m
                    ON m.board_id=b.id AND m.user_id=?
            WHERE b.visibility='shared' OR b.owner_id=? OR m.user_id=?
            ORDER BY b.id""",
        (user["id"], user["id"], user["id"]),
    ).fetchall() if user else []


def board_users(board_id, user=None, db=None):
    """Approved assignees visible to this board's members."""
    user = user if user is not None else current_user()
    db = db or get_db()
    board = db.execute(
        "SELECT visibility, owner_id FROM boards WHERE id=?", (board_id,)
    ).fetchone()
    if not board:
        return []
    if board["visibility"] == "shared":
        return db.execute(
            """SELECT * FROM users
                WHERE approved_at IS NOT NULL AND is_active=1
                ORDER BY id"""
        ).fetchall()
    return db.execute(
        """SELECT DISTINCT u.*
             FROM users u
             LEFT JOIN board_memberships m
                    ON m.user_id=u.id AND m.board_id=?
            WHERE u.approved_at IS NOT NULL AND u.is_active=1
              AND (u.id=? OR u.id=? OR m.user_id IS NOT NULL)
            ORDER BY u.id""",
        (board_id, board["owner_id"], user["id"] if user else None),
    ).fetchall()


def _board_for_resource(db, key, value):
    tables = {
        "task_id": ("tasks", "id"),
        "blocker_task_id": ("tasks", "id"),
        "col_id": ("columns", "id"),
        "update_id": ("project_updates", "id"),
        "doc_id": ("project_documents", "id"),
        "template_id": ("task_templates", "id"),
    }
    if key in tables:
        table, id_column = tables[key]
        row = db.execute(
            f"SELECT board_id FROM {table} WHERE {id_column}=?", (value,)
        ).fetchone()
        return row["board_id"] if row else None
    related_queries = {
        "comment_id": "SELECT t.board_id FROM comments c JOIN tasks t ON t.id=c.task_id WHERE c.id=?",
        "att_id": "SELECT t.board_id FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE a.id=?",
        "subtask_id": "SELECT t.board_id FROM subtasks s JOIN tasks t ON t.id=s.task_id WHERE s.id=?",
        "entry_id": "SELECT t.board_id FROM time_entries e JOIN tasks t ON t.id=e.task_id WHERE e.id=?",
    }
    query = related_queries.get(key)
    if query:
        row = db.execute(query, (value,)).fetchone()
        return row["board_id"] if row else None
    return None


@app.before_request
def enforce_board_access():
    """Fail closed for board APIs unless the request resolves to an accessible board."""
    if not request.path.startswith("/api/"):
        return None

    endpoint = request.endpoint
    non_board_endpoints = {
        "health", "check_update", "auth_status", "register_account",
        "login_account", "logout_account", "change_own_password",
        "list_boards", "create_board",
        "get_my_day", "list_users", "accept_board_invite",
        "download_backup", "list_automatic_backups", "restore_backup_api",
        "admin_list_users", "admin_create_user", "admin_approve_user",
        "admin_update_user", "admin_reset_password", "admin_delete_user",
        "admin_transfer_superadmin", "admin_list_security_events",
        "_reminders_route",
    }
    if endpoint in non_board_endpoints:
        return None

    db = get_db()
    values = request.view_args or {}
    board_ids = set()
    if values.get("board_id") is not None:
        board_ids.add(values["board_id"])
    for key in (
        "task_id", "col_id", "update_id", "doc_id", "template_id",
        "comment_id", "att_id", "subtask_id", "entry_id", "blocker_task_id",
    ):
        if values.get(key) is not None:
            board_id = _board_for_resource(db, key, values[key])
            if board_id is None:
                if key == "task_id" and endpoint == "delete_task":
                    return None
                return jsonify({"error": "Ресурс не найден"}), 404
            board_ids.add(board_id)

    if endpoint == "get_state":
        board_id = request.args.get("board_id", type=int)
        if board_id is None:
            boards_for_user = [
                row for row in accessible_board_rows(db=db)
                if row["archived_at"] is None or board_manager(row["id"], db=db)
            ]
            board_id = boards_for_user[0]["id"] if boards_for_user else None
        if board_id is not None:
            board_ids.add(board_id)
            request.environ["questlog.board_id"] = board_id
        else:
            return None
    elif endpoint in ("create_column", "create_task"):
        body = json_body()
        if body.get("board_id") is not None:
            board_ids.add(body["board_id"])
        else:
            return None
    elif endpoint == "move_task":
        body = json_body()
        if body.get("column_id") is not None:
            target_board = _board_for_resource(db, "col_id", body["column_id"])
            if target_board is None:
                return jsonify({"error": "Колонка не найдена"}), 404
            board_ids.add(target_board)
    elif endpoint == "add_task_dependency":
        body = json_body()
        if body.get("blocker_task_id") is not None:
            blocker_board = _board_for_resource(db, "task_id", body["blocker_task_id"])
            if blocker_board is None:
                return jsonify({"error": "Задача не найдена"}), 404
            board_ids.add(blocker_board)
    elif endpoint == "bulk_move_tasks":
        body = json_body()
        for key in ("source_board_id", "target_board_id"):
            if body.get(key) is not None:
                board_ids.add(body[key])
        if body.get("target_column_id") is not None:
            target_board = _board_for_resource(db, "col_id", body["target_column_id"])
            if target_board is None:
                return jsonify({"error": "Колонка не найдена"}), 404
            board_ids.add(target_board)
        if not board_ids:
            return None

    if not board_ids:
        return jsonify({"error": "Доступ к ресурсу запрещён"}), 404
    user = current_user()
    if not all(board_access(board_id, user=user, db=db) for board_id in board_ids):
        return jsonify({"error": "Доска не найдена"}), 404
    return None


def board_manager_required(view):
    @functools.wraps(view)
    def wrapper(*args, **kwargs):
        user = current_user()
        if user is None:
            return jsonify({"error": "Требуется вход"}), 401
        board_id = kwargs.get("board_id")
        if board_id is None or not board_manager(board_id, user=user):
            return jsonify({"error": "Управлять доской может только её владелец или администратор"}), 403
        return view(*args, **kwargs)

    return wrapper


def _open_session(user_id):
    """Новая сессия: в базу кладётся только хэш токена, сам токен — в cookie."""
    token = secrets.token_hex(32)
    expires = (
        datetime.datetime.now() + datetime.timedelta(days=SESSION_DAYS)
    ).isoformat(timespec="seconds")
    db = get_db()
    db.execute("DELETE FROM auth_sessions WHERE expires_at <= ?", (now_iso(),))
    db.execute(
        "INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)",
        (_hash_session_token(token), user_id, now_iso(), expires),
    )
    db.execute("UPDATE users SET last_login_at=? WHERE id=?", (now_iso(), user_id))
    db.commit()
    return token


def _auth_response(user_row, status=200):
    token = _open_session(user_row["id"])
    response = jsonify({"user": auth_user_dict(user_row)})
    response.status_code = status
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=SESSION_DAYS * 24 * 60 * 60,
        httponly=True,
        samesite="Lax",
        path="/",
        secure=_request_is_https(),
    )
    return response


def _request_is_https():
    """HTTPS самого запроса или туннеля перед ним — тогда cookie с флагом Secure.

    Туннель терминирует TLS и передаёт запрос уже по http, поэтому
    request.is_secure без учёта X-Forwarded-Proto всегда False.
    """
    if request.is_secure:
        return True
    forwarded = request.headers.get("X-Forwarded-Proto", "")
    return forwarded.split(",")[0].strip().lower() == "https"


def password_problem(password):
    if len(password) < PASSWORD_MIN_LENGTH:
        return f"Пароль короче {PASSWORD_MIN_LENGTH} символов"
    if len(password) > PASSWORD_MAX_LENGTH:
        return f"Пароль длиннее {PASSWORD_MAX_LENGTH} символов"
    return None


def name_problem(name):
    if not name:
        return "Имя обязательно"
    if len(name) > 80:
        return "Имя длиннее 80 символов"
    return None


def email_problem(email):
    if not EMAIL_RE.match(email) or len(email) > 254:
        return "Некорректная почта"
    return None


def validate_account(name, email, password):
    """Общие требования к имени, почте и паролю. None — всё в порядке."""
    return name_problem(name) or email_problem(email) or password_problem(password)


def _has_account(db):
    """Есть ли уже аккаунт со входом — по этому решается первый запуск."""
    return (
        db.execute("SELECT 1 FROM users WHERE password_hash != '' LIMIT 1").fetchone()
        is not None
    )


def _personal_owner(db=None):
    db = db or get_db()
    row = db.execute(
        "SELECT * FROM users WHERE role='superadmin' ORDER BY id LIMIT 1"
    ).fetchone()
    if row and row["is_active"] and row["approved_at"]:
        return row
    if row:
        owner_id = row["id"]
    else:
        row = db.execute("SELECT id FROM users ORDER BY id LIMIT 1").fetchone()
        if row:
            owner_id = row["id"]
        else:
            owner_id = _insert_user(db, "Я", None, "", "superadmin")

    db.execute(
        """UPDATE users SET role='superadmin', is_active=1,
                  approved_at=COALESCE(approved_at, created_at)
           WHERE id=?""",
        (owner_id,),
    )
    db.commit()
    return db.execute("SELECT * FROM users WHERE id=?", (owner_id,)).fetchone()


def _pending_count(db):
    return db.execute(
        "SELECT COUNT(*) c FROM users WHERE approved_at IS NULL"
    ).fetchone()["c"]


def _email_taken(db, email, exclude_id=None):
    query = "SELECT 1 FROM users WHERE email=?"
    params = (email,)
    if exclude_id is not None:
        query += " AND id != ?"
        params += (exclude_id,)
    return db.execute(f"{query} LIMIT 1", params).fetchone() is not None


def _insert_user(db, name, email, password_hash, role, color=None, approved=True):
    """Новая учётная запись; цвет по умолчанию — по кругу из палитры.

    approved=False — заявка: до подтверждения суперадминистратором вход закрыт.
    """
    now = now_iso()
    if color is None:
        count = db.execute("SELECT COUNT(*) c FROM users").fetchone()["c"]
        color = DEFAULT_COLORS[count % len(DEFAULT_COLORS)]
    cur = db.execute(
        """INSERT INTO users (name, color, created_at, email, password_hash, role,
                              is_active, approved_at)
           VALUES (?,?,?,?,?,?,1,?)""",
        (name, color, now, email, password_hash, role, now if approved else None),
    )
    return cur.lastrowid


def _store_password(db, user_id, password, keep_token_hash=None):
    """Новый пароль и закрытие сеансов, кроме текущего, если он передан."""
    db.execute(
        "UPDATE users SET password_hash=? WHERE id=?", (hash_password(password), user_id)
    )
    if keep_token_hash:
        db.execute(
            "DELETE FROM auth_sessions WHERE user_id=? AND token_hash != ?",
            (user_id, keep_token_hash),
        )
    else:
        db.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))


def admin_required(view):
    @functools.wraps(view)
    def wrapper(*args, **kwargs):
        user = current_user()
        if user is None:
            return jsonify({"error": "Требуется вход"}), 401
        if user["role"] not in ("admin", "superadmin"):
            return jsonify({"error": "Действие доступно только администратору"}), 403
        return view(*args, **kwargs)

    return wrapper


def superadmin_required(view):
    @functools.wraps(view)
    def wrapper(*args, **kwargs):
        user = current_user()
        if user is None:
            return jsonify({"error": "Требуется вход"}), 401
        if user["role"] != "superadmin":
            return jsonify({"error": "Действие доступно только супер админу"}), 403
        return view(*args, **kwargs)

    return wrapper


@app.route("/api/auth/status")
def auth_status():
    """Кто вошёл, нужен ли первый аккаунт и сколько ждёт заявок.

    Счётчик заявок нужен суперадминистратору для отметки на кнопке
    «Пользователи»; остальным он не показывается.
    """
    user = current_user()
    db = get_db()
    if APP_EDITION == "personal":
        return jsonify(
            {
                "edition": APP_EDITION,
                "authenticated": True,
                "needs_setup": False,
                "pending_users": 0,
                "user": auth_user_dict(user),
            }
        )
    pending = 0
    if user is not None and user["role"] == "superadmin":
        pending = _pending_count(db)
    return jsonify(
        {
            "edition": APP_EDITION,
            "authenticated": user is not None,
            "needs_setup": not _has_account(db),
            "pending_users": pending if APP_EDITION == "corporate" else 0,
            "user": auth_user_dict(user) if user else None,
        }
    )


@app.route("/api/auth/register", methods=["POST"])
def register_account():
    """Первый аккаунт становится суперадминистратором, остальные подают заявку.

    Открытая регистрация выдавала доступ всем, кто открыл страницу, поэтому
    новая учётная запись ждёт подтверждения суперадминистратора в панели
    «Пользователи». Пароль человек выбирает сам, а суперадминистратору не
    приходится его придумывать и передавать.

    В базе, созданной до появления входа, уже есть участник без пароля
    (по умолчанию «Я»). Его и получает первый аккаунт: назначенные на него
    задачи не приходится переназначать.
    """
    data = json_body()
    name = text_field(data, "name")
    email = text_field(data, "email").lower()
    password = text_field(data, "password", strip=False)
    problem = validate_account(name, email, password)
    if problem:
        return jsonify({"error": problem}), 400

    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    if _email_taken(db, email):
        db.rollback()
        return jsonify({"error": "Эта почта уже используется"}), 409

    first_account = not _has_account(db)
    if not first_account and _pending_count(db) >= MAX_PENDING_USERS:
        db.rollback()
        return jsonify(
            {
                "error": "Слишком много заявок ждут подтверждения; "
                "попросите суперадминистратора разобрать их"
            }
        ), 429

    # Лимит считает только заявки, которые действительно создадут запись:
    # повтор занятой почты и отказ по пределу не съедают квоту.
    address = _client_address()
    delay = _reserve_attempts(
        (
            (("register", address), REGISTRATION_ATTEMPT_LIMIT),
            (("register-global", "all"), REGISTRATION_GLOBAL_LIMIT),
        )
    )
    if delay:
        db.rollback()
        return _too_many_attempts("регистрации", delay)

    # Хэшируем только после всех дешёвых проверок: иначе спам сжигал бы CPU.
    password_hash = hash_password(password)
    if not first_account:
        _insert_user(db, name, email, password_hash, "member", approved=False)
        db.commit()
        return jsonify({"pending": True}), 202

    legacy = db.execute(
        "SELECT id FROM users WHERE password_hash = '' ORDER BY id LIMIT 1"
    ).fetchone()
    if legacy:
        user_id = legacy["id"]
        db.execute(
            """UPDATE users SET name=?, email=?, password_hash=?, role='superadmin', is_active=1,
                      approved_at=?
               WHERE id=?""",
            (name, email, password_hash, now_iso(), user_id),
        )
    else:
        user_id = _insert_user(db, name, email, password_hash, "superadmin")
    db.commit()
    row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    return _auth_response(row, 201)


@app.route("/api/auth/login", methods=["POST"])
def login_account():
    data = json_body()
    email = text_field(data, "email").lower()
    password = text_field(data, "password", strip=False)
    delay = _reserve_attempts(
        (
            (("login", email), LOGIN_ATTEMPT_LIMIT),
            (("login-address", _client_address()), LOGIN_ADDRESS_LIMIT),
        )
    )
    if delay:
        return _too_many_attempts("входа", delay)
    row = get_db().execute("SELECT * FROM users WHERE email=?", (email,)).fetchone()
    if (
        not row
        or not row["password_hash"]
        or not verify_password(password, row["password_hash"])
    ):
        # Попытка уже учтена резервированием, даже если пароль неверен.
        return jsonify({"error": "Неверная почта или пароль"}), 401
    # Счётчик почты сбрасываем, адресный бюджет — нет: иначе успешный
    # вход своей учёткой обнулял бы его и открывал новую пачку перебора.
    _reset_attempts(("login", email))
    if not row["approved_at"]:
        return jsonify({"error": "Учётная запись ждёт подтверждения суперадминистратором"}), 403
    if not row["is_active"]:
        return jsonify({"error": "Учётная запись отключена суперадминистратором"}), 403
    return _auth_response(row)


@app.route("/api/auth/logout", methods=["POST"])
def logout_account():
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        db = get_db()
        db.execute(
            "DELETE FROM auth_sessions WHERE token_hash=?", (_hash_session_token(token),)
        )
        db.commit()
    request.environ["questlog.user"] = None
    response = jsonify({"ok": True})
    response.delete_cookie(SESSION_COOKIE, path="/")
    return response


@app.route("/api/auth/password", methods=["POST"])
def change_own_password():
    """Смена своего пароля по текущему.

    Текущая сессия остаётся рабочей — иначе человек выкинул бы сам себя
    из приложения сразу после смены. Остальные сеансы закрываются: пароль
    мог быть причиной выхода, и старые cookie больше не должны работать.
    """
    user = current_user()
    data = json_body()
    current_password = text_field(data, "current_password", strip=False)
    new_password = text_field(data, "new_password", strip=False)
    delay = _reserve_attempt(("password", user["id"]), PASSWORD_ATTEMPT_LIMIT)
    if delay:
        return _too_many_attempts("смены пароля", delay)
    if not verify_password(current_password, user["password_hash"]):
        return jsonify({"error": "Текущий пароль неверен"}), 400
    _reset_attempts(("password", user["id"]))
    problem = password_problem(new_password)
    if problem:
        return jsonify({"error": problem}), 400
    if verify_password(new_password, user["password_hash"]):
        return jsonify({"error": "Новый пароль совпадает с текущим"}), 400

    db = get_db()
    token = request.cookies.get(SESSION_COOKIE)
    _store_password(
        db, user["id"], new_password, _hash_session_token(token) if token else None
    )
    db.commit()
    return jsonify({"ok": True})


# ============================================================
# Backups
# ============================================================
class BackupArchiveFile:
    """Файл готовой копии, удаляющий свою временную папку при закрытии.

    send_file() отдаёт файл в режиме direct_passthrough: сервер закрывает
    обёртку файла, а не объект Response, поэтому Response.call_on_close()
    в этом режиме не вызывается.
    """

    def __init__(self, path, directory):
        self._file = open(path, "rb")
        self._directory = directory

    def read(self, size=-1):
        return self._file.read(size)

    def seekable(self):
        return True

    def seek(self, offset, whence=0):
        return self._file.seek(offset, whence)

    def tell(self):
        return self._file.tell()

    def close(self):
        try:
            self._file.close()
        finally:
            shutil.rmtree(self._directory, ignore_errors=True)


def cleanup_export_directories(max_age_seconds=12 * 60 * 60):
    """Убирает папки выгрузок, оставшиеся от прерванных скачиваний."""
    cutoff = time.time() - max_age_seconds
    for path in Path(APP_DIR).glob("questlog-export-*"):
        try:
            if path.is_dir() and path.stat().st_mtime < cutoff:
                shutil.rmtree(path, ignore_errors=True)
        except OSError:
            continue


@app.route("/api/backups", methods=["POST"])
@superadmin_required
def download_backup():
    """Create a consistent, downloadable archive of the local application data."""
    cleanup_export_directories()
    temp_dir = tempfile.mkdtemp(prefix="questlog-export-", dir=APP_DIR)
    archive_path = os.path.join(temp_dir, "QuestLog-backup.zip")
    try:
        create_backup(DB_PATH, ATTACH_DIR, DOC_DIR, archive_path)
        response = send_file(
            BackupArchiveFile(archive_path, temp_dir),
            mimetype="application/zip",
            as_attachment=True,
            download_name="QuestLog-backup.zip",
        )
        response.content_length = os.path.getsize(archive_path)
        return response
    except (OSError, sqlite3.Error):
        shutil.rmtree(temp_dir, ignore_errors=True)
        logging.getLogger(__name__).exception("Не удалось подготовить резервную копию QuestLog")
        return jsonify({"error": "Не удалось создать резервную копию"}), 500


@app.route("/api/backups", methods=["GET"])
@superadmin_required
def list_automatic_backups():
    backups = []
    with BACKUP_LOCK:
        for path in sorted(
            Path(BACKUP_DIR).glob(f"{AUTO_PREFIX}*.zip"),
            key=lambda item: item.name,
            reverse=True,
        ):
            match = re.fullmatch(r"questlog-auto-(\d{4}-\d{2}-\d{2})-\d{6}\.zip", path.name)
            if not match or not path.is_file():
                continue
            backups.append(
                {"name": path.name, "date": match.group(1), "size_bytes": path.stat().st_size}
            )
    return jsonify(backups)


@app.route("/api/backups/restore", methods=["POST"])
@superadmin_required
def restore_backup_api():
    uploaded = request.files.get("file")
    if uploaded is None:
        data = request.get_json(silent=True) or {}
        backup_name = data.get("backup_name")
        if not isinstance(backup_name, str) or not re.fullmatch(
            r"questlog-auto-\d{4}-\d{2}-\d{2}-\d{6}\.zip", backup_name
        ):
            return jsonify({"error": "Выберите файл резервной копии"}), 400
        uploaded = Path(BACKUP_DIR) / backup_name
        if not uploaded.is_file():
            return jsonify({"error": "Автоматическая копия не найдена"}), 404
    elif not uploaded.filename:
        return jsonify({"error": "Выберите файл резервной копии"}), 400
    try:
        restore_backup(
            uploaded,
            DB_PATH,
            ATTACH_DIR,
            DOC_DIR,
            BACKUP_DIR,
            database_migration=migrate_db,
        )
    except (ValueError, zipfile.BadZipFile, sqlite3.DatabaseError, EOFError) as exc:
        return jsonify({"error": str(exc)}), 400
    except OSError:
        logging.getLogger(__name__).exception("Не удалось восстановить резервную копию QuestLog")
        return jsonify({"error": "Не удалось восстановить копию. Перед операцией сохранена резервная копия текущих данных."}), 500
    return jsonify({"ok": True})


# ============================================================
# Boards
# ============================================================
@app.route("/api/boards", methods=["GET"])
def list_boards():
    db = get_db()
    user = current_user()
    rows = accessible_board_rows(user=user, db=db)
    return jsonify(
        [
            {
                "id": row["id"],
                "name": row["name"],
                "archived": bool(row["archived_at"]),
                "can_manage": board_manager(row["id"], user=user, db=db),
            }
            for row in rows
            if not row["archived_at"] or board_manager(row["id"], user=user, db=db)
        ]
    )


@app.route("/api/boards/<int:board_id>/archive", methods=["PUT"])
@board_manager_required
def set_board_archived(board_id):
    data = request.get_json(force=True)
    archived = data.get("archived")
    if not isinstance(archived, bool):
        return jsonify({"error": "Архивный статус должен быть true или false"}), 400

    db = get_db()
    board = db.execute(
        "SELECT id, name, archived_at FROM boards WHERE id=?", (board_id,)
    ).fetchone()
    if not board:
        return jsonify({"error": "Доска не найдена"}), 404

    if archived and not board["archived_at"]:
        active_count = sum(
            row["archived_at"] is None
            for row in accessible_board_rows(user=current_user(), db=db)
        )
        if active_count <= 1:
            return jsonify({"error": "Нельзя архивировать последнюю активную доску"}), 400
        archived_at = now_iso()
    else:
        archived_at = board["archived_at"] if archived else None

    db.execute("UPDATE boards SET archived_at=? WHERE id=?", (archived_at, board_id))
    db.commit()
    return jsonify({"id": board_id, "name": board["name"], "archived": archived})


@app.route("/api/boards", methods=["POST"])
def create_board():
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Название доски обязательно"}), 400
    db = get_db()
    user = current_user()
    cur = db.execute(
        """INSERT INTO boards (name, created_at, owner_id, visibility)
           VALUES (?,?,?,'private')""",
        (name, now_iso(), user["id"]),
    )
    board_id = cur.lastrowid
    for i, cname in enumerate(DEFAULT_COLUMNS):
        db.execute(
            "INSERT INTO columns (board_id, name, position, is_done_state) VALUES (?,?,?,?)",
            (board_id, cname, i, 1 if cname in ("Done", "Cancelled") else 0),
        )
    db.commit()
    return jsonify({"id": board_id, "name": name, "archived": False, "can_manage": True}), 201
@app.route("/api/boards/<int:board_id>", methods=["PUT"])
@board_manager_required
def rename_board(board_id):
    """Переименование доски и правка описания проекта.

    Оба поля необязательны по отдельности, но пустое имя по-прежнему
    отклоняется: переименование — единственный способ сменить заголовок.
    """
    data = request.get_json(force=True)
    db = get_db()
    board = db.execute("SELECT id FROM boards WHERE id=?", (board_id,)).fetchone()
    if not board:
        return jsonify({"error": "Доска не найдена"}), 404

    fields = {}
    if "name" in data:
        name = (data["name"] or "").strip()
        if not name:
            return jsonify({"error": "Название доски обязательно"}), 400
        fields["name"] = name
    if "description" in data:
        description = data["description"] or ""
        if len(description) > MAX_PROJECT_DESC_CHARS:
            return jsonify({"error": f"Описание длиннее {MAX_PROJECT_DESC_CHARS} символов"}), 400
        fields["description"] = description
    if not fields:
        return jsonify({"error": "Нечего сохранять"}), 400

    set_clause = ", ".join(f"{k}=?" for k in fields)
    db.execute(f"UPDATE boards SET {set_clause} WHERE id=?", (*fields.values(), board_id))
    if "name" in fields:
        log_event(board_id, "project_renamed", f"Проект переименован в «{fields['name']}»", db=db)
    if "description" in fields and fields["description"]:
        log_event(board_id, "project_description", "Обновлено описание проекта", db=db)
    db.commit()
    row = db.execute("SELECT * FROM boards WHERE id=?", (board_id,)).fetchone()
    return jsonify(project_dict(row))


@app.route("/api/boards/<int:board_id>/members", methods=["GET"])
def list_board_members(board_id):
    db = get_db()
    board = db.execute(
        "SELECT owner_id FROM boards WHERE id=?", (board_id,)
    ).fetchone()
    if not board:
        return jsonify({"error": "Доска не найдена"}), 404
    members = db.execute(
        """SELECT DISTINCT u.id, u.name, u.email, u.color, u.role,
                  CASE WHEN u.id=? THEN 1 ELSE 0 END AS is_owner
             FROM users u
             LEFT JOIN board_memberships m
                    ON m.user_id=u.id AND m.board_id=?
            WHERE u.approved_at IS NOT NULL AND u.is_active=1
              AND (u.id=? OR m.user_id IS NOT NULL)
            ORDER BY is_owner DESC, u.name COLLATE NOCASE""",
        (board["owner_id"], board_id, board["owner_id"]),
    ).fetchall()
    invite = db.execute(
        """SELECT expires_at FROM board_invites
            WHERE board_id=? AND revoked_at IS NULL AND expires_at>?
            ORDER BY created_at DESC LIMIT 1""",
        (board_id, now_iso()),
    ).fetchone()
    user = current_user()
    return jsonify(
        {
            "members": [
                {
                    "id": row["id"],
                    "name": row["name"],
                    "color": safe_color(row["color"]),
                    "is_owner": bool(row["is_owner"]),
                }
                for row in members
            ],
            "can_manage": board_manager(board_id, user=user, db=db),
            "invite_expires_at": invite["expires_at"] if invite else None,
        }
    )


@app.route("/api/boards/<int:board_id>/invites", methods=["POST"])
@board_manager_required
def create_board_invite(board_id):
    db = get_db()
    board = db.execute("SELECT id FROM boards WHERE id=?", (board_id,)).fetchone()
    if not board:
        return jsonify({"error": "Доска не найдена"}), 404
    token = secrets.token_urlsafe(32)
    token_hash = _hash_session_token(token)
    created_at = now_iso()
    expires_at = (
        datetime.datetime.now() + datetime.timedelta(days=7)
    ).isoformat(timespec="seconds")
    db.execute(
        """UPDATE board_invites SET revoked_at=?
            WHERE board_id=? AND revoked_at IS NULL""",
        (created_at, board_id),
    )
    db.execute(
        """INSERT INTO board_invites
               (token_hash, board_id, created_by, created_at, expires_at)
           VALUES (?,?,?,?,?)""",
        (token_hash, board_id, current_user()["id"], created_at, expires_at),
    )
    log_event(board_id, "invite_created", "Создана ссылка-приглашение на доску", db=db)
    db.commit()
    invite_url = f"{request.host_url.rstrip('/')}/?invite={urllib.parse.quote(token)}"
    return jsonify({"invite_url": invite_url, "expires_at": expires_at}), 201


@app.route("/api/boards/<int:board_id>/invites", methods=["DELETE"])
@board_manager_required
def revoke_board_invites(board_id):
    db = get_db()
    revoked_at = now_iso()
    db.execute(
        """UPDATE board_invites SET revoked_at=?
            WHERE board_id=? AND revoked_at IS NULL""",
        (revoked_at, board_id),
    )
    log_event(board_id, "invite_revoked", "Ссылка-приглашение отозвана", db=db)
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/boards/<int:board_id>/members/<int:user_id>", methods=["DELETE"])
@board_manager_required
def remove_board_member(board_id, user_id):
    db = get_db()
    board = db.execute(
        "SELECT owner_id FROM boards WHERE id=?", (board_id,)
    ).fetchone()
    if not board:
        return jsonify({"error": "Доска не найдена"}), 404
    if board["owner_id"] == user_id:
        return jsonify({"error": "Владельца доски нельзя удалить из участников"}), 400
    deleted = db.execute(
        "DELETE FROM board_memberships WHERE board_id=? AND user_id=?",
        (board_id, user_id),
    ).rowcount
    if not deleted:
        return jsonify({"error": "Участник не найден"}), 404
    log_event(board_id, "member_removed", "Участник удалён с доски", db=db)
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/board-invites/<token>/accept", methods=["POST"])
def accept_board_invite(token):
    if len(token) < 32 or len(token) > 128:
        return jsonify({"error": "Ссылка-приглашение недействительна или истекла"}), 404
    user = current_user()
    db = get_db()
    invite = db.execute(
        """SELECT i.board_id, b.name
             FROM board_invites i JOIN boards b ON b.id=i.board_id
            WHERE i.token_hash=? AND i.revoked_at IS NULL AND i.expires_at>?
              AND b.archived_at IS NULL""",
        (_hash_session_token(token), now_iso()),
    ).fetchone()
    if not invite:
        return jsonify({"error": "Ссылка-приглашение недействительна или истекла"}), 404
    if not user:
        return jsonify({"error": "Сначала войдите в подтверждённую учётную запись"}), 401
    db.execute(
        """INSERT OR IGNORE INTO board_memberships
               (board_id, user_id, granted_by, created_at)
           VALUES (?,?,NULL,?)""",
        (invite["board_id"], user["id"], now_iso()),
    )
    log_event(invite["board_id"], "member_joined", "Участник присоединился по приглашению", db=db)
    db.commit()
    return jsonify({"board_id": invite["board_id"], "board_name": invite["name"]})


@app.route("/api/boards/<int:board_id>/project", methods=["GET"])
def get_project(board_id):
    """Всё содержимое drawer-а одним запросом: описание, обновления, документы."""
    db = get_db()
    board = db.execute("SELECT * FROM boards WHERE id=?", (board_id,)).fetchone()
    if not board:
        abort(404)
    updates = db.execute(
        "SELECT * FROM project_updates WHERE board_id=? ORDER BY entry_date DESC, id DESC",
        (board_id,),
    ).fetchall()
    documents = db.execute(
        "SELECT * FROM project_documents WHERE board_id=? ORDER BY created_at DESC, id DESC",
        (board_id,),
    ).fetchall()
    events = db.execute(
        "SELECT * FROM project_events WHERE board_id=? ORDER BY id DESC LIMIT ?",
        (board_id, EVENT_LIMIT),
    ).fetchall()
    return jsonify(
        {
            "project": project_dict(board),
            "updates": [project_update_dict(u) for u in updates],
            "documents": [project_document_dict(d) for d in documents],
            "events": [event_dict(e) for e in events],
            "digest": project_digest(board_id),
        }
    )


@app.route("/api/boards/<int:board_id>/events", methods=["GET"])
def list_project_events(board_id):
    """Лента изменений проекта, свежие сверху."""
    limit = max(1, min(request.args.get("limit", default=100, type=int), 500))
    db = get_db()
    if not db.execute("SELECT id FROM boards WHERE id=?", (board_id,)).fetchone():
        abort(404)
    rows = db.execute(
        "SELECT * FROM project_events WHERE board_id=? ORDER BY id DESC LIMIT ?",
        (board_id, limit),
    ).fetchall()
    return jsonify([event_dict(r) for r in rows])


# ------------------------------------------------------------
# Досье проекта: всё, что известно о проекте, одной страницей
# ------------------------------------------------------------
def _stuck_tasks(tasks, columns, users):
    """Зависшие задачи: по ним видно, где проект буксует.

    Зависшая — не в завершающей колонке и при этом хотя бы одно из трёх:
    без исполнителя, срок уже прошёл, либо её не трогали дольше двух недель.
    """
    today = datetime.date.today()
    stale_before = (
        datetime.datetime.now() - datetime.timedelta(days=STUCK_STALE_DAYS)
    ).isoformat(timespec="seconds")
    done_ids = {c["id"] for c in columns if c["is_done_state"]}
    column_names = {c["id"]: c["name"] for c in columns}

    result = []
    for task in tasks:
        if task["column_id"] in done_ids:
            continue
        reasons = []
        if not task["assignee_id"] or task["assignee_id"] not in users:
            reasons.append("без исполнителя")
        if task["due_date"]:
            try:
                if datetime.date.fromisoformat(task["due_date"]) < today:
                    reasons.append("срок прошёл")
            except ValueError:
                pass  # некорректный срок — просто не считаем его прошедшим
        if (task["updated_at"] or "") < stale_before:
            reasons.append(f"без движения {STUCK_STALE_DAYS} дн.")
        if not reasons:
            continue
        result.append(
            {
                "id": task["id"],
                "title": task["title"],
                "column": column_names.get(task["column_id"], ""),
                "assignee": users[task["assignee_id"]]["name"]
                if task["assignee_id"] in users
                else "Без исполнителя",
                "due_date": task["due_date"] or "",
                "updated_at": task["updated_at"] or "",
                "reasons": reasons,
            }
        )
    # Сначала те, у которых причина серьёзнее: сортируем по числу причин.
    result.sort(key=lambda t: (-len(t["reasons"]), t["updated_at"]))
    return result


def _project_report_data(board_id):
    """Собирает данные отчёта. Общая часть для JSON и HTML-страницы."""
    db = get_db()
    board = db.execute("SELECT * FROM boards WHERE id=?", (board_id,)).fetchone()
    if not board:
        abort(404)

    columns = db.execute(
        "SELECT * FROM columns WHERE board_id=? ORDER BY position", (board_id,)
    ).fetchall()
    users = {u["id"]: u for u in db.execute("SELECT * FROM users ORDER BY id").fetchall()}

    tasks = db.execute(
        "SELECT * FROM tasks WHERE board_id=? ORDER BY created_at", (board_id,)
    ).fetchall()

    # Время по задачам: сумма длительностей и признак «таймер идёт».
    time_by_task = {
        r["task_id"]: (r["total"], bool(r["running"]))
        for r in db.execute(
            """SELECT task_id, COALESCE(SUM(duration_seconds), 0) AS total,
                      MAX(CASE WHEN stopped_at IS NULL THEN 1 ELSE 0 END) AS running
               FROM time_entries GROUP BY task_id"""
        ).fetchall()
    }

    done_columns = {c["id"] for c in columns if c["is_done_state"]}
    by_column = []
    for column in columns:
        in_column = [t for t in tasks if t["column_id"] == column["id"]]
        by_column.append(
            {
                "name": column["name"],
                "total": len(in_column),
                "done": bool(column["is_done_state"]),
            }
        )

    by_assignee = {}
    for task in tasks:
        key = task["assignee_id"]
        entry = by_assignee.setdefault(
            key,
            {
                "user_id": key,
                "name": users[key]["name"] if key in users else "Без исполнителя",
                "color": users[key]["color"] if key in users else None,
                "tasks": 0,
                "done": 0,
                "time_seconds": 0,
            },
        )
        entry["tasks"] += 1
        if task["column_id"] in done_columns:
            entry["done"] += 1
        entry["time_seconds"] += time_by_task.get(task["id"], (0, False))[0]

    by_priority = {"high": 0, "medium": 0, "normal": 0, "low": 0}
    tag_counts = {}
    for task in tasks:
        by_priority[task["priority"]] = by_priority.get(task["priority"], 0) + 1
        for tag in (t for t in task["tags"].split(",") if t):
            tag_counts[tag] = tag_counts.get(tag, 0) + 1

    done_count = sum(1 for t in tasks if t["column_id"] in done_columns)
    stuck = _stuck_tasks(tasks, columns, users)
    documents = db.execute(
        "SELECT * FROM project_documents WHERE board_id=? ORDER BY created_at, id", (board_id,)
    ).fetchall()
    updates = db.execute(
        "SELECT * FROM project_updates WHERE board_id=? ORDER BY entry_date DESC, id DESC",
        (board_id,),
    ).fetchall()
    doc_size = sum(d["size_bytes"] for d in documents)

    created_at = board["created_at"]
    last_activity = max(
        [t["updated_at"] for t in tasks] + [d["updated_at"] for d in documents] or [created_at]
    )

    return {
        "project": project_dict(board),
        "generated_at": now_iso(),
        "created_at": created_at,
        "last_activity_at": last_activity,
        "totals": {
            "tasks": len(tasks),
            "done": done_count,
            "active": len(tasks) - done_count,
            "documents": len(documents),
            "documents_size": doc_size,
            "updates": len(updates),
            "time_seconds": sum(v[0] for v in time_by_task.values()),
            "running_timers": sum(1 for v in time_by_task.values() if v[1]),
        },
        "by_column": by_column,
        "stuck": stuck,
        "by_assignee": sorted(by_assignee.values(), key=lambda e: (-e["tasks"], e["name"])),
        "by_priority": by_priority,
        "top_tags": sorted(
            ({"tag": t, "count": c} for t, c in tag_counts.items()),
            key=lambda e: (-e["count"], e["tag"]),
        )[:8],
        "updates": [project_update_dict(u) for u in updates],
        "documents": [project_document_dict(d) for d in documents],
    }


@app.route("/api/boards/<int:board_id>/report.html")
def project_report_page(board_id):
    """Отчёт одной страницей: открывается во вкладке, печатается в PDF
    через диалог печати браузера. Считает всё, что уже есть в доске."""
    theme = request.args.get("theme") if request.args.get("theme") in THEMES else "retro"
    return _report_page(board_id, theme=theme)


def _report_page(board_id, theme="retro", standalone=False):
    """Собирает страницу отчёта.

    standalone=True кладёт стили прямо в страницу: такой отчёт открывается
    из папки на чужом компьютере, где нет ни QuestLog, ни /static/style.css.
    """
    data = _project_report_data(board_id)
    totals = data["totals"]
    project = data["project"]

    def esc(value):
        return html.escape(value or "", quote=True)

    def duration(seconds):
        s = max(0, int(seconds or 0))
        h, m = s // 3600, (s % 3600) // 60
        if h and m:
            return f"{h} ч {m} мин"
        if h:
            return f"{h} ч"
        return f"{m} мин" if m else "меньше минуты"

    def duration_short(seconds):
        """Тот же формат, но короче: в плитках «104 ч 57 мин» переносится
        на две строки и ломает сетку итогов."""
        s = max(0, int(seconds or 0))
        h, m = s // 3600, (s % 3600) // 60
        if h >= 10:
            return f"{h} ч"
        if h:
            return f"{h} ч {m} мин"
        return f"{m} мин" if m else "меньше минуты"

    def duration_cell(seconds):
        """Для таблиц: у нуля вместо слов прочерк — колонка не должна
        разрастаться из-за одного «меньше минуты»."""
        return "—" if int(seconds or 0) <= 0 else duration_short(seconds)

    stuck_rows = "".join(
        f"""      <tr>
        <td>{esc(t['title'])}<span class="report-stuck-reasons">{esc(', '.join(t['reasons']))}</span></td>
        <td>{esc(t['assignee'])}</td>
        <td>{esc(t['column'])}</td>
        <td class="num">{esc(t['due_date'][10:].replace('-', '.') if t['due_date'] else '—')}</td>
      </tr>"""
        for t in data["stuck"]
    ) or '      <tr><td colspan="4" class="report-empty">Зависших задач нет</td></tr>'

    max_column = max((c["total"] for c in data["by_column"]), default=0) or 1
    column_rows = "".join(
        f"""      <li class="report-bar-row">
        <span class="report-bar-name">{esc(c['name'])}</span>
        <span class="report-bar-track"><span class="report-bar-fill{' done' if c['done'] else ''}"
              style="width: {round(c['total'] / max_column * 100)}%"></span></span>
        <span class="report-bar-value">{c['total']}</span>
      </li>"""
        for c in data["by_column"]
    )

    assignee_rows = "".join(
        f"""      <tr>
        <td>{esc(e['name'])}</td>
        <td class="num">{e['done']} / {e['tasks']}</td>
        <td class="num">{duration_cell(e['time_seconds'])}</td>
      </tr>"""
        for e in data["by_assignee"]
    ) or '      <tr><td colspan="3" class="report-empty">Задачи ещё не назначены</td></tr>'

    priority_rows = "".join(
        f"""      <li class="report-chip-row"><span class="report-priority">
          <span class="priority-mark priority-{key}" aria-hidden="true"></span>{esc(PRIORITY_LABELS.get(key, key))}</span><b>{count}</b></li>"""
        for key, count in data["by_priority"].items()
        if count
    ) or '      <li class="report-empty">Нет задач</li>'

    tag_rows = "".join(
        f'      <span class="report-tag">{esc(t["tag"])} <b>{t["count"]}</b></span>'
        for t in data["top_tags"]
    ) or '<span class="report-empty">Тегов пока нет</span>'

    update_items = "".join(
        f"""      <li class="report-update">
        <span class="report-update-date">{esc(_format_entry_date(u['entry_date']))}</span>
        <b>{esc(u['title'])}</b>
        {f'<p>{esc(u["text"])}</p>' if u["text"] else ""}
      </li>"""
        for u in data["updates"]
    ) or '      <li class="report-empty">Обновлений пока нет</li>'

    document_rows = "".join(
        f"""      <tr><td>{esc(d['filename'])}</td><td class="num">{esc(_format_size(d['size_bytes']))}</td>
        <td class="num">{esc(d['updated_at'][:10])}</td></tr>"""
        for d in data["documents"]
    ) or '      <tr><td colspan="3" class="report-empty">Документов пока нет</td></tr>'

    completion = round(totals["done"] / totals["tasks"] * 100) if totals["tasks"] else 0

    styles = (
        f"<style>\n{_static_css()}\n</style>"
        if standalone
        else '<link rel="stylesheet" href="/static/style.css">'
    )

    return f"""<!DOCTYPE html>
<html lang="ru" data-theme="{theme}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Отчёт по проекту «{esc(project['name'])}» · QuestLog</title>
{styles}
</head>
<body class="report-page">
  <main class="report-card">
    <header class="report-head">
      <div class="report-brand">QuestLog · досье проекта</div>
      <h1>{esc(project['name'])}</h1>
      <p class="report-meta">Собрано {esc(data['generated_at'][:16].replace('T', ', '))} · проект живёт с {esc(data['created_at'][:10])} · последнее изменение {esc(data['last_activity_at'][:10])}</p>
    </header>

    <section class="report-totals">
      <div class="report-total"><b>{totals['tasks']}</b><span>задач</span></div>
      <div class="report-total"><b>{completion}%</b><span>выполнено</span></div>
      <div class="report-total"><b>{duration_short(totals['time_seconds'])}</b><span>затрачено</span></div>
      <div class="report-total"><b>{totals['updates']}</b><span>обновлений</span></div>
      <div class="report-total"><b>{totals['documents']}</b><span>документов, {_format_size(totals['documents_size'])}</span></div>
    </section>

    <section class="report-section">
      <h2>Описание</h2>
      <p class="report-desc">{esc(project['description']) or 'Описание пока не заполнено.'}</p>
    </section>

    <section class="report-section">
      <h2>Задачи по колонкам</h2>
      <ul class="report-bars">{column_rows}</ul>
    </section>

    <section class="report-section">
      <h2>Зависшие задачи</h2>
      <p class="report-note">Без исполнителя, с просроченным сроком или без движения больше {STUCK_STALE_DAYS} дней — всё, что мешает проекту идти.</p>
      <table class="report-table">
        <thead><tr><th>Задача</th><th>Исполнитель</th><th>Колонка</th><th class="num">срок</th></tr></thead>
        <tbody>{stuck_rows}</tbody>
      </table>
    </section>

    <section class="report-section report-two-col">
      <div>
        <h2>Люди</h2>
        <table class="report-table">
          <thead><tr><th>Участник</th><th class="num">готово</th><th class="num">время</th></tr></thead>
          <tbody>{assignee_rows}</tbody>
        </table>
      </div>
      <div>
        <h2>Приоритеты и теги</h2>
        <ul class="report-chips">{priority_rows}</ul>
        <div class="report-tags">{tag_rows}</div>
      </div>
    </section>

    <section class="report-section">
      <h2>История обновлений</h2>
      <ol class="report-updates">{update_items}</ol>
    </section>

    <section class="report-section">
      <h2>Документы</h2>
      <table class="report-table">
        <thead><tr><th>Файл</th><th class="num">размер</th><th class="num">изменён</th></tr></thead>
        <tbody>{document_rows}</tbody>
      </table>
    </section>

    <footer class="report-foot">
      Отчёт собран из данных доски. «Готово» считается по колонкам со статусом
      «завершающим» (по умолчанию Done и Cancelled).
    </footer>
  </main>
</body>
</html>
"""


@app.route("/api/boards/<int:board_id>/sharing", methods=["PUT"])
@board_manager_required
def set_project_sharing(board_id):
    """Публичный доступ к документации проекта по отдельной read-only ссылке."""
    data = request.get_json(force=True)
    is_public = data.get("is_public")
    if not isinstance(is_public, bool):
        return jsonify({"error": "is_public должен быть true или false"}), 400
    db = get_db()
    board = db.execute("SELECT * FROM boards WHERE id=?", (board_id,)).fetchone()
    if not board:
        return jsonify({"error": "Доска не найдена"}), 404

    # Токен создаётся один раз и переживает выключение — иначе старая
    # ссылка из письма перестала бы работать после повторного включения.
    token = board["public_token"]
    if is_public and not token:
        token = uuid.uuid4().hex
    db.execute(
        "UPDATE boards SET docs_public=?, public_token=? WHERE id=?",
        (1 if is_public else 0, token, board_id),
    )
    log_event(board_id, "sharing_changed", "Документация открыта по публичной ссылке" if is_public else "Публичная ссылка отключена", db=db)
    db.commit()
    return jsonify(
        {
            "docs_public": is_public,
            "public_token": token if is_public else None,
            "public_path": f"/public/docs/{token}" if is_public else None,
        }
    )


# ------------------------------------------------------------
# Обновления проекта (changelog)
# ------------------------------------------------------------
@app.route("/api/boards/<int:board_id>/updates", methods=["POST"])
def create_project_update(board_id):
    data = request.get_json(force=True)
    title = (data.get("title") or "").strip()
    if not title:
        return jsonify({"error": "Заголовок обновления обязателен"}), 400
    entry_date = valid_due_date(data.get("entry_date", ""))
    if entry_date is None:
        return jsonify({"error": "Некорректная дата обновления"}), 400
    if not entry_date:
        entry_date = datetime.date.today().isoformat()

    db = get_db()
    if not db.execute("SELECT id FROM boards WHERE id=?", (board_id,)).fetchone():
        abort(404)
    ts = now_iso()
    cur = db.execute(
        """INSERT INTO project_updates (board_id, user_id, title, text, entry_date, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?)""",
        (board_id, actor_id(), title, data.get("text") or "", entry_date, ts, ts),
    )
    row = db.execute("SELECT * FROM project_updates WHERE id=?", (cur.lastrowid,)).fetchone()
    log_event(board_id, "update_added", f"Обновление «{title}»", db=db)
    db.commit()
    return jsonify(project_update_dict(row)), 201


@app.route("/api/project-updates/<int:update_id>", methods=["PUT"])
def update_project_update(update_id):
    data = request.get_json(force=True)
    db = get_db()
    row = db.execute("SELECT * FROM project_updates WHERE id=?", (update_id,)).fetchone()
    if not row:
        return jsonify({"error": "Обновление не найдено"}), 404

    fields = {}
    if "title" in data:
        title = (data["title"] or "").strip()
        if not title:
            return jsonify({"error": "Заголовок обновления обязателен"}), 400
        fields["title"] = title
    if "text" in data:
        fields["text"] = data["text"] or ""
    if "entry_date" in data:
        entry_date = valid_due_date(data["entry_date"])
        if entry_date is None:
            return jsonify({"error": "Некорректная дата обновления"}), 400
        if entry_date:
            fields["entry_date"] = entry_date
    if not fields:
        return jsonify({"error": "Нечего сохранять"}), 400

    fields["updated_at"] = now_iso()
    set_clause = ", ".join(f"{k}=?" for k in fields)
    db.execute(f"UPDATE project_updates SET {set_clause} WHERE id=?", (*fields.values(), update_id))
    log_event(row["board_id"], "update_edited", f"Обновление «{fields.get('title', row['title'])}» изменено", db=db)
    db.commit()
    row = db.execute("SELECT * FROM project_updates WHERE id=?", (update_id,)).fetchone()
    return jsonify(project_update_dict(row))


@app.route("/api/project-updates/<int:update_id>", methods=["DELETE"])
def delete_project_update(update_id):
    db = get_db()
    row = db.execute("SELECT board_id, title FROM project_updates WHERE id=?", (update_id,)).fetchone()
    db.execute("DELETE FROM project_updates WHERE id=?", (update_id,))
    if row:
        log_event(row["board_id"], "update_deleted", f"Обновление «{row['title']}» удалено", db=db)
    db.commit()
    return jsonify({"ok": True})


# ------------------------------------------------------------
# Документы проекта
# ------------------------------------------------------------
@app.route("/api/boards/<int:board_id>/documents", methods=["POST"])
def upload_project_document(board_id):
    db = get_db()
    if not db.execute("SELECT id FROM boards WHERE id=?", (board_id,)).fetchone():
        abort(404)
    if "file" not in request.files:
        return jsonify({"error": "Файл не передан"}), 400
    file = request.files["file"]
    original_name = safe_document_name(file.filename)
    if not original_name:
        return jsonify({"error": "Пустое имя файла"}), 400

    ext = os.path.splitext(original_name)[1]
    stored_name = f"{uuid.uuid4().hex}{ext}"
    path = os.path.join(document_dir(board_id), stored_name)
    file.save(path)
    size = os.path.getsize(path)

    ts = now_iso()
    try:
        cur = db.execute(
            """INSERT INTO project_documents (board_id, filename, stored_name, size_bytes, created_at, updated_at)
               VALUES (?,?,?,?,?,?)""",
            (board_id, original_name, stored_name, size, ts, ts),
        )
        row = db.execute("SELECT * FROM project_documents WHERE id=?", (cur.lastrowid,)).fetchone()
        log_event(board_id, "doc_added", f"Документ «{original_name}» загружен", db=db)
        db.commit()
    except Exception:
        db.rollback()
        if os.path.exists(path):
            os.remove(path)
        raise
    return jsonify(project_document_dict(row)), 201


@app.route("/api/boards/<int:board_id>/documents/text", methods=["POST"])
def create_project_text_document(board_id):
    """Создать текстовый документ прямо в приложении.

    Обновления в проекте пишутся на месте, а из документов раньше можно было
    только загрузить готовый файл — из-за этого простую заметку приходилось
    заводить в проводнике. Файл остаётся обычным файлом в папке доски: то,
    что создано здесь, потом так же скачивается и правится снаружи.
    """
    data = request.get_json(force=True)
    db = get_db()
    if not db.execute("SELECT id FROM boards WHERE id=?", (board_id,)).fetchone():
        abort(404)

    filename = safe_document_name(data.get("filename"))
    if not filename:
        return jsonify({"error": "Имя документа обязательно"}), 400
    # Формат задаёт приложение, а не человек: документы, созданные здесь,
    # всегда текстовые. Написал текстовое расширение — оставляем (так тоже
    # понятно), написал другое или не написал ничего — markdown.
    if document_preview_kind(filename) != "text":
        filename = f"{os.path.splitext(filename)[0]}.md"

    body = data.get("text") or ""
    if len(body.encode("utf-8")) > MAX_TEXT_DOCUMENT_BYTES:
        return jsonify({"error": "Документ слишком большой"}), 400

    if db.execute(
        "SELECT 1 FROM project_documents WHERE board_id=? AND filename=?",
        (board_id, filename),
    ).fetchone():
        return jsonify({"error": "Документ с таким именем уже есть"}), 409

    stored_name = f"{uuid.uuid4().hex}{os.path.splitext(filename)[1]}"
    path = os.path.join(document_dir(board_id), stored_name)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(body)

    ts = now_iso()
    try:
        cur = db.execute(
            """INSERT INTO project_documents (board_id, filename, stored_name, size_bytes, created_at, updated_at)
               VALUES (?,?,?,?,?,?)""",
            (board_id, filename, stored_name, os.path.getsize(path), ts, ts),
        )
        row = db.execute("SELECT * FROM project_documents WHERE id=?", (cur.lastrowid,)).fetchone()
        log_event(board_id, "doc_added", f"Документ «{filename}» создан", db=db)
        db.commit()
    except Exception:
        db.rollback()
        if os.path.exists(path):
            os.remove(path)
        raise
    return jsonify(project_document_dict(row)), 201


@app.route("/api/project-documents/<int:doc_id>/content", methods=["GET"])
def read_project_document_content(doc_id):
    """Содержимое текстового документа плюс отпечаток файла.

    Отпечаток (размер и время изменения) нужен, чтобы при сохранении не
    затереть правку, сделанную в файле снаружи, пока документ был открыт.
    """
    row = _text_document_row(doc_id)
    if row is None:
        return jsonify({"error": "Документ не найден или не текстовый"}), 404
    path = os.path.join(document_dir(row["board_id"]), row["stored_name"])
    if not os.path.exists(path):
        abort(404)
    with open(path, encoding="utf-8", errors="replace") as fh:
        text = fh.read()
    return jsonify(
        {"filename": row["filename"], "text": text, "stamp": _file_stamp(path)}
    )


@app.route("/api/project-documents/<int:doc_id>/content", methods=["PUT"])
def write_project_document_content(doc_id):
    """Сохранить содержимое текстового документа на диск."""
    data = request.get_json(force=True)
    row = _text_document_row(doc_id)
    if row is None:
        return jsonify({"error": "Документ не найден или не текстовый"}), 404

    body = data.get("text")
    if not isinstance(body, str):
        return jsonify({"error": "Нужен текст документа"}), 400
    if len(body.encode("utf-8")) > MAX_TEXT_DOCUMENT_BYTES:
        return jsonify({"error": "Документ слишком большой"}), 400

    path = os.path.join(document_dir(row["board_id"]), row["stored_name"])
    if not os.path.exists(path):
        abort(404)

    sent_stamp = data.get("stamp")
    if sent_stamp and sent_stamp != _file_stamp(path):
        # Файл трогали мимо приложения — молча перезаписать его нельзя.
        return jsonify({"error": "Файл изменился на диске — откройте его заново"}), 409

    with open(path, encoding="utf-8", errors="replace") as fh:
        previous_body = fh.read()
    previous_stat = os.stat(path)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(body)
    db = get_db()
    try:
        db.execute(
            "UPDATE project_documents SET size_bytes=?, updated_at=? WHERE id=?",
            (os.path.getsize(path), now_iso(), doc_id),
        )
        log_event(row["board_id"], "doc_edited", f"Документ «{row['filename']}» изменён", db=db)
        db.commit()
    except Exception:
        db.rollback()
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(previous_body)
        # Текст вернули, но запись уже сдвинула время изменения файла.
        # Отпечаток (stamp) изменился бы, и открытый снаружи документ
        # считался бы чужим, а в списке появилось бы новое время —
        # возвращаем и время файла, а не только текст.
        os.utime(path, ns=(previous_stat.st_atime_ns, previous_stat.st_mtime_ns))
        raise
    row = db.execute("SELECT * FROM project_documents WHERE id=?", (doc_id,)).fetchone()
    return jsonify(project_document_dict(row))


def _text_document_row(doc_id):
    """Строка документа, если его можно открыть текстом, иначе None."""
    db = get_db()
    row = db.execute("SELECT * FROM project_documents WHERE id=?", (doc_id,)).fetchone()
    if row and document_preview_kind(row["filename"]) == "text":
        return row
    return None


def _file_stamp(path):
    """Отпечаток файла для защиты от перезаписи чужой правки."""
    stat = os.stat(path)
    return f"{stat.st_size}-{int(stat.st_mtime)}"


@app.route("/api/project-documents/<int:doc_id>", methods=["PUT"])
def rename_project_document(doc_id):
    data = request.get_json(force=True)
    db = get_db()
    row = db.execute("SELECT * FROM project_documents WHERE id=?", (doc_id,)).fetchone()
    if not row:
        return jsonify({"error": "Документ не найден"}), 404

    new_name = safe_document_name(data.get("filename"))
    if not new_name:
        return jsonify({"error": "Имя файла обязательно"}), 400
    # Расширение менять нельзя: содержимое файла от переименования не
    # меняется, а подпись и просмотрщик смотрят именно на него. Назвать
    # картинку «смета.txt» — значит соврать о типе. Присланное чужое
    # расширение отбрасываем, исходное возвращаем всегда: иначе документ
    # мог бы остаться без расширения вообще и стал бы неоткрываемым.
    base, ext = os.path.splitext(new_name)
    original_ext = os.path.splitext(row["filename"])[1]
    if ext and ext.lower() != original_ext.lower():
        new_name = base or new_name
    if not os.path.splitext(new_name)[1]:
        new_name += original_ext
    # Два файла с одинаковым именем в списке выглядят как ошибка, а на диске
    # лежат под случайными именами и молча перетирают друг друга при выгрузке.
    taken = db.execute(
        "SELECT 1 FROM project_documents WHERE board_id=? AND filename=? AND id<>?",
        (row["board_id"], new_name, doc_id),
    ).fetchone()
    if taken:
        return jsonify({"error": "Документ с таким именем уже есть"}), 409

    db.execute(
        "UPDATE project_documents SET filename=?, updated_at=? WHERE id=?",
        (new_name, now_iso(), doc_id),
    )
    log_event(row["board_id"], "doc_renamed", f"Документ переименован: «{row['filename']}» → «{new_name}»", db=db)
    db.commit()
    row = db.execute("SELECT * FROM project_documents WHERE id=?", (doc_id,)).fetchone()
    return jsonify(project_document_dict(row))


@app.route("/api/project-documents/<int:doc_id>", methods=["DELETE"])
def delete_project_document(doc_id):
    db = get_db()
    row = db.execute("SELECT * FROM project_documents WHERE id=?", (doc_id,)).fetchone()
    if row:
        path = os.path.join(document_dir(row["board_id"]), row["stored_name"])
        db.execute("DELETE FROM project_documents WHERE id=?", (doc_id,))
        log_event(row["board_id"], "doc_deleted", f"Документ «{row['filename']}» удалён", db=db)
        db.commit()
        if os.path.exists(path):
            os.remove(path)
    return jsonify({"ok": True})


@app.route("/api/project-documents/<int:doc_id>/download")
def download_project_document(doc_id):
    db = get_db()
    row = db.execute("SELECT * FROM project_documents WHERE id=?", (doc_id,)).fetchone()
    if not row:
        abort(404)
    mime = mimetypes.guess_type(row["filename"])[0] or "application/octet-stream"
    # ?inline=1 — превью в лайтбоксе: браузер рисует PDF во фрейме только
    # при Content-Disposition: inline, с attachment он молча скачивает файл.
    inline_preview = request.args.get("inline") == "1" and mime in INLINE_PREVIEW_MIMES
    return send_from_directory(
        document_dir(row["board_id"]), row["stored_name"], as_attachment=not inline_preview,
        download_name=row["filename"], mimetype=mime,
    )


def _project_changelog_text(updates):
    """Обновления проекта обычным текстом — для архива и публичной страницы."""
    if not updates:
        return ""
    lines = []
    for u in updates:
        lines.append(f"## {u['entry_date']} — {u['title']}")
        if u["text"]:
            lines.append("")
            lines.append(u["text"])
        lines.append("")
    return "\n".join(lines)


@app.route("/api/boards/<int:board_id>/dossier")
def download_project_dossier(board_id):
    """Досье проекта одним архивом, который читается без QuestLog.

    Внутри — самодостаточная страница отчёта со встроенными стилями,
    история обновлений, лента событий и сами документы. Отдал архив
    человеку: он открыл папку и прочитал проект, даже если приложение
    закрыто, а у него QuestLog нет.
    """
    db = get_db()
    board = db.execute("SELECT * FROM boards WHERE id=?", (board_id,)).fetchone()
    if not board:
        abort(404)
    documents = db.execute(
        "SELECT * FROM project_documents WHERE board_id=? ORDER BY created_at, id", (board_id,)
    ).fetchall()
    updates = db.execute(
        "SELECT * FROM project_updates WHERE board_id=? ORDER BY entry_date DESC, id DESC",
        (board_id,),
    ).fetchall()
    events = db.execute(
        "SELECT * FROM project_events WHERE board_id=? ORDER BY id", (board_id,)
    ).fetchall()
    users = {
        r["id"]: r["name"]
        for r in db.execute("SELECT id, name FROM users").fetchall()
    }

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("досье.html", _report_page(board_id, standalone=True))
        changelog = _project_changelog_text(updates)
        archive.writestr("обновления.md", changelog or "Обновлений пока нет.")
        archive.writestr("события.md", _events_markdown(events, users))
        archive.writestr(
            "задачи.txt",
            _tasks_plain_text(
                board,
                db.execute(
                    "SELECT * FROM columns WHERE board_id=? ORDER BY position", (board_id,)
                ).fetchall(),
                db.execute(
                    "SELECT * FROM tasks WHERE board_id=? ORDER BY created_at", (board_id,)
                ).fetchall(),
                users,
            ),
        )
        taken = set()
        folder = document_dir(board_id)
        for doc in documents:
            path = os.path.join(folder, doc["stored_name"])
            if not os.path.exists(path):
                continue  # файл могли удалить с диска вручную — не ломаем архив
            # Имя в архиве — только базовое, без пути: иначе файл с именем
            # «../../что-то» распаковался бы вне папки (Zip Slip).
            archive.write(path, f"документы/{unique_archive_name(doc['filename'], taken)}")
    buffer.seek(0)
    return send_file(
        buffer,
        mimetype="application/zip",
        as_attachment=True,
        download_name=f"{safe_document_name(board['name']) or 'проект'}-досье.zip",
    )


def _tasks_plain_text(board, columns, tasks, users):
    """Задачи по колонкам обычным текстом — чтобы вставить в письмо.

    В письме не нужен ни HTML, ни архив: достаточно списка, который
    читается в любом редакторе, даже в блокноте. users — словарь
    «id участника → имя», тот же, что и для ленты событий.
    """
    today = datetime.date.today()
    lines = [f"{board['name']} — задачи на {today.strftime('%d.%m.%Y')}", ""]
    for column in columns:
        in_column = [t for t in tasks if t["column_id"] == column["id"]]
        if not in_column:
            continue
        lines.append(f"{column['name']} ({len(in_column)})")
        for task in in_column:
            parts = []
            assignee = users.get(task["assignee_id"])
            parts.append(assignee or "без исполнителя")
            if task["due_date"]:
                parts.append(f"до {task['due_date'][8:10]}.{task['due_date'][5:7]}")
            if task["priority"] in ("high", "medium"):
                parts.append("срочно" if task["priority"] == "high" else "средний")
            lines.append(f"- {task['title']} ({', '.join(parts)})")
        lines.append("")
    if len(lines) <= 2:
        lines.append("Задач пока нет.")
        lines.append("")
    return "\n".join(lines)


def _events_markdown(events, users):
    """Лента событий в Markdown — по дням, свежие сверху."""
    if not events:
        return "Событий пока нет.\n"
    by_day = {}
    for event in events:
        by_day.setdefault(event["created_at"][:10], []).append(event)
    lines = []
    for day in sorted(by_day, reverse=True):
        lines.append(f"## {day}")
        lines.append("")
        for event in by_day[day]:
            who = users.get(event["user_id"], "Кто-то")
            lines.append(f"- {event['created_at'][11:16]} — {event['text']} ({who})")
        lines.append("")
    return "\n".join(lines)


# ------------------------------------------------------------
# Публичный доступ по ссылке
# ------------------------------------------------------------
@app.after_request
def public_response_headers(response):
    """Заголовки публичной страницы документации.

    nosniff — чтобы браузер не стал догадываться о типе файла и не
    исполнил его как скрипт; он же нужен скачиваемым файлам, иначе
    браузер может открыть вложение как страницу. no-store — чтобы
    закрытая или переименованная документация не осталась в кэше
    браузера или прокси. Остальным ответам приложения эти заголовки
    не нужны, поэтому и не трогаем их.
    """
    if request.path.startswith(("/public/", "/api/attachments/", "/api/project-documents/")):
        response.headers["X-Content-Type-Options"] = "nosniff"
    if request.path.startswith("/public/"):
        response.headers["Cache-Control"] = "no-store"
    return response


def _public_project(token):
    """Доска по действующему токену. Выключенный или неверный — как нет."""
    return get_db().execute(
        "SELECT * FROM boards WHERE public_token=? AND docs_public=1", (token,)
    ).fetchone()


def _plural(count, one, few, many):
    """Русские числительные: 1 задача, 2 задачи, 5 задач."""
    tail = count % 100
    if 11 <= tail <= 14:
        return many
    tail %= 10
    if tail == 1:
        return one
    if 2 <= tail <= 4:
        return few
    return many


def _plural_count(count, one, few, many):
    return f"{count} {_plural(count, one, few, many)}"


def project_digest(board_id, days=14):
    """Связный пересказ: что изменилось в проекте за последние дни.

    Лента событий отвечает на вопрос «что случилось», а этот текст — на
    «что изменилось»: одной строкой, как писали бы в письме.
    """
    db = get_db()
    since_dt = datetime.datetime.now() - datetime.timedelta(days=days)
    since = since_dt.isoformat(timespec="seconds")

    created = db.execute(
        "SELECT COUNT(*) c FROM tasks WHERE board_id=? AND created_at>=?", (board_id, since)
    ).fetchone()["c"]
    done = db.execute(
        "SELECT COUNT(*) c FROM tasks t JOIN columns c ON c.id=t.column_id"
        " WHERE t.board_id=? AND c.is_done_state=1 AND t.updated_at>=?",
        (board_id, since),
    ).fetchone()["c"]
    docs = db.execute(
        "SELECT COUNT(*) c FROM project_documents WHERE board_id=? AND created_at>=?",
        (board_id, since),
    ).fetchone()["c"]
    updates = db.execute(
        "SELECT COUNT(*) c FROM project_updates WHERE board_id=? AND created_at>=?",
        (board_id, since),
    ).fetchone()["c"]

    if not any((created, done, docs, updates)):
        return ""

    pieces = []
    if created:
        pieces.append(f"добавлено {_plural_count(created, 'задача', 'задачи', 'задач')}")
    if done:
        pieces.append(f"закрыто {_plural_count(done, 'задача', 'задачи', 'задач')}")
    if updates:
        pieces.append(f"вышло {_plural_count(updates, 'обновление', 'обновления', 'обновлений')}")
    if docs:
        pieces.append(f"приложено {_plural_count(docs, 'документ', 'документа', 'документов')}")
    return f"С {since_dt.strftime('%d.%m')}: " + ", ".join(pieces) + "."


def _format_size(num_bytes):
    if num_bytes < 1024:
        return f"{num_bytes} Б"
    if num_bytes < 1024 * 1024:
        return f"{num_bytes / 1024:.1f} КБ"
    return f"{num_bytes / 1024 / 1024:.1f} МБ"


def _format_entry_date(value):
    """Дата обновления в виде 04.10.2026 — как в интерфейсе приложения."""
    try:
        parsed = datetime.date.fromisoformat(value or "")
    except ValueError:
        return value or ""
    return parsed.strftime("%d.%m.%Y")


@app.route("/public/docs/<token>")
def public_project_docs(token):
    """Страница документации проекта для тех, кому дали ссылку.

    Только чтение: описать, скачать, посмотреть обновления. Всё, что
    приходит из файлов и полей, экранируется — страница отдаётся
    наравне с приложением по тому же origin.
    """
    board = _public_project(token)
    if not board:
        abort(404)
    db = get_db()
    documents = db.execute(
        "SELECT * FROM project_documents WHERE board_id=? ORDER BY created_at, id",
        (board["id"],),
    ).fetchall()
    updates = db.execute(
        "SELECT * FROM project_updates WHERE board_id=? ORDER BY entry_date DESC, id DESC",
        (board["id"],),
    ).fetchall()

    def esc(value):
        return html.escape(value or "", quote=True)

    doc_rows = "".join(
        f"""      <li class="public-doc">
        <span class="public-doc-name">{esc(doc["filename"])}</span>
        <span class="public-doc-meta">{esc(_format_size(doc["size_bytes"]))} · {esc(doc["updated_at"][:10])}</span>
        <a class="public-doc-download" href="/public/docs/{token}/{doc["id"]}/download">скачать</a>
      </li>"""
        for doc in documents
    )
    update_rows = "".join(
        f"""      <li class="public-update">
        <span class="public-update-date">{esc(_format_entry_date(u["entry_date"]))}</span>
        <span class="public-update-title">{esc(u["title"])}</span>
        {f'<p class="public-update-text">{esc(u["text"])}</p>' if u["text"] else ""}
      </li>"""
        for u in updates
    )

    return f"""<!DOCTYPE html>
<html lang="ru" data-theme="retro">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{esc(board["name"])} — документация · QuestLog</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body class="public-page">
  <main class="public-card">
    <header class="public-card-head">
      <span class="logo-mark">&#9670;</span>
      <h1>{esc(board["name"])}</h1>
      <p class="public-brand">QuestLog · документация проекта</p>
    </header>
    <section class="public-section">
      <h2>Описание</h2>
      <p class="public-desc">{esc(board["description"]) or "Описание пока не заполнено."}</p>
    </section>
    <section class="public-section">
      <h2>Обновления</h2>
      {f'<ul class="public-list">{update_rows}</ul>' if updates else '<p class="public-empty">Обновлений пока нет.</p>'}
    </section>
    <section class="public-section">
      <h2>Документы</h2>
      {f'<ul class="public-list">{doc_rows}</ul>' if documents else '<p class="public-empty">Файлов пока нет.</p>'}
    </section>
    <footer class="public-foot">Страница доступна всем, у кого есть ссылка. Отключить её можно в приложении QuestLog.</footer>
  </main>
</body>
</html>
"""


@app.route("/public/docs/<token>/<int:doc_id>/download")
def public_download_project_document(token, doc_id):
    board = _public_project(token)
    if not board:
        abort(404)
    db = get_db()
    row = db.execute(
        "SELECT * FROM project_documents WHERE id=? AND board_id=?", (doc_id, board["id"])
    ).fetchone()
    if not row:
        abort(404)
    # Всегда как вложение: страница документации и приложение живут на
    # одном origin, поэтому отдавать отсюда «настоящий» HTML нельзя.
    mime = mimetypes.guess_type(row["filename"])[0] or "application/octet-stream"
    return send_from_directory(
        document_dir(board["id"]), row["stored_name"], as_attachment=True,
        download_name=row["filename"], mimetype=mime,
    )

# ============================================================
# Full board state (columns + tasks + users) in one call
# ============================================================
@app.route("/api/state")
def get_state():
    board_id = request.environ.get(
        "questlog.board_id", request.args.get("board_id", type=int)
    )
    db = get_db()
    if not board_id:
        rows = [
            row for row in accessible_board_rows(db=db)
            if not row["archived_at"] or board_manager(row["id"], db=db)
        ]
        row = rows[0] if rows else None
        board_id = row["id"] if row else None
    if not board_id:
        return jsonify({"board_id": None, "columns": [], "users": []})

    columns = db.execute(
        "SELECT * FROM columns WHERE board_id=? ORDER BY position", (board_id,)
    ).fetchall()

    result_columns = []
    # Агрегаты времени для карточек: сумма длительностей всех записей
    # и флаг «таймер запущен» (есть незакрытая запись).
    time_stats = {}
    for r in db.execute(
        """SELECT task_id,
                  COALESCE(SUM(duration_seconds), 0) AS total,
                  MAX(CASE WHEN stopped_at IS NULL THEN 1 ELSE 0 END) AS running
           FROM time_entries GROUP BY task_id"""
    ).fetchall():
        time_stats[r["task_id"]] = (r["total"], bool(r["running"]))

    for col in columns:
        tasks = db.execute(
            "SELECT * FROM tasks WHERE column_id=? ORDER BY position", (col["id"],)
        ).fetchall()
        task_list = []
        for t in tasks:
            cc = db.execute(
                "SELECT COUNT(*) c FROM comments WHERE task_id=?", (t["id"],)
            ).fetchone()["c"]
            ac = db.execute(
                "SELECT COUNT(*) c FROM attachments WHERE task_id=?", (t["id"],)
            ).fetchone()["c"]
            st = db.execute(
                "SELECT COUNT(*) total, COALESCE(SUM(done), 0) done FROM subtasks WHERE task_id=?", (t["id"],)
            ).fetchone()
            tspent, trun = time_stats.get(t["id"], (0, False))
            task_list.append(task_dict(t, cc, ac, st["total"], st["done"], tspent, trun))
        result_columns.append(
            {
                "id": col["id"],
                "name": col["name"],
                "position": col["position"],
                "is_done_state": bool(col["is_done_state"]),
                "tasks": task_list,
            }
        )

    users = (
        [current_user()]
        if APP_EDITION == "personal"
        else board_users(board_id, db=db)
    )
    return jsonify(
        {
            "board_id": board_id,
            "columns": result_columns,
            "users": [user_dict(u) for u in users],
            "current_user": auth_user_dict(current_user()),
        }
    )


# ============================================================
# «Мои сроки»: задачи со сроком на неделю вперёд одним запросом
# ============================================================
@app.route("/api/my-day")
def get_my_day():
    """Задачи текущего пользователя, которые попадают в «Мои сроки».

    Экрану нужны только сроки до ближайшей недели, а не состояние
    каждой доски целиком: тот запрос тянет все задачи со счётчиками.
    Отбор тот же, что был на клиенте: назначено текущему пользователю,
    не в done-колонке и срок не позже сегодня+7. Граница считается
    по локальной дате: сервер и браузер живут на одной машине, иначе
    «сегодня» у них разъехалось бы.
    """
    user = current_user()
    if not user:
        return jsonify({"error": "Требуется вход"}), 401
    cutoff = (datetime.date.today() + datetime.timedelta(days=7)).isoformat()
    db = get_db()
    rows = db.execute(
        """SELECT t.id, t.title, t.due_date, t.priority,
                  t.board_id, b.name AS board_name,
                  t.column_id, c.name AS column_name,
                  (SELECT dc.id FROM columns dc
                    WHERE dc.board_id = t.board_id AND dc.is_done_state = 1
                    ORDER BY dc.position, dc.id LIMIT 1) AS done_column_id
             FROM tasks t
             JOIN columns c ON c.id = t.column_id
             JOIN boards b ON b.id = t.board_id
            WHERE t.assignee_id = ?
              AND c.is_done_state = 0
              AND t.due_date <> ''
              AND t.due_date <= ?
            ORDER BY t.due_date, t.id""",
        (user["id"], cutoff),
    ).fetchall()
    return jsonify(
        {
            "tasks": [
                dict(row) for row in rows
                if board_access(row["board_id"], user=user, db=db)
            ]
        }
    )


# ============================================================
# Columns
# ============================================================
@app.route("/api/columns", methods=["POST"])
def create_column():
    data = request.get_json(force=True)
    board_id = data.get("board_id")
    name = (data.get("name") or "").strip()
    if not board_id or not name:
        return jsonify({"error": "board_id и name обязательны"}), 400
    db = get_db()
    max_pos = db.execute(
        "SELECT COALESCE(MAX(position), -1) m FROM columns WHERE board_id=?", (board_id,)
    ).fetchone()["m"]
    cur = db.execute(
        "INSERT INTO columns (board_id, name, position, is_done_state) VALUES (?,?,?,0)",
        (board_id, name, max_pos + 1),
    )
    log_event(board_id, "column_created", f"Колонка «{name}» создана", db=db)
    db.commit()
    return jsonify({"id": cur.lastrowid, "name": name, "position": max_pos + 1}), 201


@app.route("/api/columns/<int:col_id>", methods=["PUT"])
def rename_column(col_id):
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "name обязателен"}), 400
    db = get_db()
    db.execute("UPDATE columns SET name=? WHERE id=?", (name, col_id))
    column = db.execute("SELECT board_id FROM columns WHERE id=?", (col_id,)).fetchone()
    if column:
        log_event(column["board_id"], "column_renamed", f"Колонка переименована в «{name}»", db=db)
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/columns/<int:col_id>", methods=["DELETE"])
def delete_column(col_id):
    db = get_db()
    column = db.execute("SELECT board_id, name FROM columns WHERE id=?", (col_id,)).fetchone()
    if not column:
        return jsonify({"error": "Колонка не найдена"}), 404
    board_id = column["board_id"]
    name = column["name"]
    count = db.execute("SELECT COUNT(*) c FROM tasks WHERE column_id=?", (col_id,)).fetchone()["c"]
    if count > 0:
        return jsonify({"error": "Нельзя удалить колонку с задачами. Сначала перенесите их."}), 400
    db.execute("DELETE FROM columns WHERE id=?", (col_id,))
    log_event(board_id, "column_deleted", f"Колонка «{name}» удалена", db=db)
    db.commit()
    return jsonify({"ok": True})


# ============================================================
# Tasks
# ============================================================
@app.route("/api/tasks", methods=["POST"])
def create_task():
    data = request.get_json(force=True)
    board_id = data.get("board_id")
    column_id = data.get("column_id")
    title = (data.get("title") or "").strip()
    if not board_id or not column_id or not title:
        return jsonify({"error": "board_id, column_id, title обязательны"}), 400
    priority = data.get("priority", "normal")
    if priority not in ("high", "medium", "normal", "low"):
        return jsonify({"error": "Неизвестный приоритет"}), 400
    due_date = valid_due_date(data.get("due_date", ""))
    if due_date is None:
        return jsonify({"error": "Некорректная дата срока"}), 400
    recurrence = data.get("recurrence", "none")
    if not isinstance(recurrence, str) or recurrence not in RECURRENCE_INTERVALS:
        return jsonify({"error": "Неизвестный интервал повторения"}), 400
    recurrence_day = (
        datetime.date.fromisoformat(due_date).day
        if recurrence == "monthly" and due_date
        else None
    )
    raw_subtasks = data.get("subtasks", [])
    if not isinstance(raw_subtasks, list) or any(
        not isinstance(title, str) for title in raw_subtasks
    ):
        return jsonify({"error": "subtasks должен быть списком названий"}), 400
    subtask_titles = [title.strip() for title in raw_subtasks if title.strip()]

    db = get_db()
    column = db.execute(
        "SELECT board_id FROM columns WHERE id=?", (column_id,)
    ).fetchone()
    if not column or column["board_id"] != board_id:
        return jsonify({"error": "Колонка не принадлежит указанной доске"}), 400
    assignee_id = data.get("assignee_id")
    if assignee_id is not None and not any(
        row["id"] == assignee_id for row in board_users(board_id, db=db)
    ):
        return jsonify({"error": "Исполнитель не входит в эту доску"}), 400
    max_pos = db.execute(
        "SELECT COALESCE(MAX(position), -1) m FROM tasks WHERE column_id=?", (column_id,)
    ).fetchone()["m"]
    ts = now_iso()
    tags = ",".join([t.strip() for t in (data.get("tags") or []) if t.strip()])
    cur = db.execute(
        """INSERT INTO tasks (board_id, column_id, title, description, priority,
           assignee_id, tags, due_date, recurrence, recurrence_day, position,
           created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (
            board_id, column_id, title, data.get("description", ""),
            priority, assignee_id,
            tags, due_date, recurrence, recurrence_day, max_pos + 1, ts, ts,
        ),
    )
    for position, subtask_title in enumerate(subtask_titles):
        db.execute(
            """
            INSERT INTO subtasks (task_id, title, done, position, created_at)
            VALUES (?, ?, 0, ?, ?)
            """,
            (cur.lastrowid, subtask_title, position, ts),
        )
    row = db.execute("SELECT * FROM tasks WHERE id=?", (cur.lastrowid,)).fetchone()
    log_event(board_id, "task_created", f"Задача «{title}» создана", db=db)
    db.commit()
    return jsonify(task_dict(row)), 201


@app.route("/api/boards/<int:board_id>/task-templates")
def list_task_templates(board_id):
    db = get_db()
    if not db.execute("SELECT 1 FROM boards WHERE id=?", (board_id,)).fetchone():
        abort(404)
    templates = db.execute(
        "SELECT * FROM task_templates WHERE board_id=? ORDER BY name COLLATE NOCASE, id",
        (board_id,),
    ).fetchall()
    result = []
    for template in templates:
        item = dict(template)
        item["tags"] = [tag for tag in template["tags"].split(",") if tag]
        item["subtasks"] = [
            subtask["title"]
            for subtask in db.execute(
                """
                SELECT title FROM task_template_subtasks
                WHERE template_id=? ORDER BY position, id
                """,
                (template["id"],),
            ).fetchall()
        ]
        result.append(item)
    return jsonify(result)


@app.route("/api/tasks/<int:task_id>/template", methods=["POST"])
def save_task_template(task_id):
    db = get_db()
    task = db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        abort(404)
    timestamp = now_iso()
    db.execute(
        """
        INSERT INTO task_templates (
            board_id, name, title, description, priority, assignee_id, tags,
            recurrence, recurrence_day, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(board_id, name) DO UPDATE SET
            title=excluded.title,
            description=excluded.description,
            priority=excluded.priority,
            assignee_id=excluded.assignee_id,
            tags=excluded.tags,
            recurrence=excluded.recurrence,
            recurrence_day=excluded.recurrence_day,
            updated_at=excluded.updated_at
        """,
        (
            task["board_id"], task["title"], task["title"], task["description"],
            task["priority"], task["assignee_id"], task["tags"], task["recurrence"],
            task["recurrence_day"], timestamp, timestamp,
        ),
    )
    template = db.execute(
        "SELECT id FROM task_templates WHERE board_id=? AND name=?",
        (task["board_id"], task["title"]),
    ).fetchone()
    db.execute(
        "DELETE FROM task_template_subtasks WHERE template_id=?",
        (template["id"],),
    )
    subtasks = db.execute(
        "SELECT title, position FROM subtasks WHERE task_id=? ORDER BY position, id",
        (task_id,),
    ).fetchall()
    for subtask in subtasks:
        db.execute(
            """
            INSERT INTO task_template_subtasks (template_id, title, position)
            VALUES (?, ?, ?)
            """,
            (template["id"], subtask["title"], subtask["position"]),
        )
    db.commit()
    return jsonify({"id": template["id"], "name": task["title"]}), 201


@app.route("/api/task-templates/<int:template_id>", methods=["DELETE"])
def delete_task_template(template_id):
    db = get_db()
    deleted = db.execute("DELETE FROM task_templates WHERE id=?", (template_id,))
    if not deleted.rowcount:
        return jsonify({"error": "Шаблон не найден"}), 404
    db.commit()
    return jsonify({"ok": True})


def create_next_recurring_task(db, task_id, source_column_id):
    task = db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task or task["recurrence"] == "none":
        return None
    if db.execute(
        "SELECT 1 FROM recurring_task_links WHERE source_task_id=?",
        (task_id,),
    ).fetchone():
        return None

    destination = db.execute(
        "SELECT id, board_id, is_done_state FROM columns WHERE id=?",
        (source_column_id,),
    ).fetchone()
    if not destination or destination["board_id"] != task["board_id"] or destination["is_done_state"]:
        destination = db.execute(
            """
            SELECT id, board_id FROM columns
            WHERE board_id=? AND is_done_state=0
            ORDER BY position LIMIT 1
            """,
            (task["board_id"],),
        ).fetchone()
    if not destination:
        destination = db.execute(
            "SELECT id, board_id FROM columns WHERE board_id=? ORDER BY position LIMIT 1",
            (task["board_id"],),
        ).fetchone()
    if not destination:
        return None
    destination_column_id = destination["id"]
    position = db.execute(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM tasks WHERE column_id=?",
        (destination_column_id,),
    ).fetchone()[0]
    timestamp = now_iso()
    next_due_date = next_recurrence_due_date(
        task["due_date"], task["recurrence"], task["recurrence_day"]
    )
    cursor = db.execute(
        """
        INSERT INTO tasks (
            board_id, column_id, title, description, priority, assignee_id, tags,
            due_date, recurrence, recurrence_day, position, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            task["board_id"], destination_column_id, task["title"], task["description"],
            task["priority"], task["assignee_id"], task["tags"], next_due_date,
            task["recurrence"], task["recurrence_day"], position, timestamp, timestamp,
        ),
    )
    next_task_id = cursor.lastrowid
    subtasks = db.execute(
        "SELECT title, position FROM subtasks WHERE task_id=? ORDER BY position",
        (task_id,),
    ).fetchall()
    for subtask in subtasks:
        db.execute(
            """
            INSERT INTO subtasks (task_id, title, done, position, created_at)
            VALUES (?, ?, 0, ?, ?)
            """,
            (next_task_id, subtask["title"], subtask["position"], timestamp),
        )
    db.execute(
        """
        INSERT INTO recurring_task_links (source_task_id, next_task_id, created_at)
        VALUES (?, ?, ?)
        """,
        (task_id, next_task_id, timestamp),
    )
    log_event(
        task["board_id"],
        "task_created",
        f"Создан следующий повтор задачи «{task['title']}»",
        db=db,
    )
    return next_task_id


@app.route("/api/tasks/<int:task_id>")
def get_task(task_id):
    db = get_db()
    row = db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        abort(404)
    comments = db.execute(
        "SELECT * FROM comments WHERE task_id=? ORDER BY id", (task_id,)
    ).fetchall()
    attachments = db.execute(
        "SELECT * FROM attachments WHERE task_id=? ORDER BY id", (task_id,)
    ).fetchall()
    subtasks = db.execute(
        "SELECT * FROM subtasks WHERE task_id=? ORDER BY position", (task_id,)
    ).fetchall()
    time_entries = db.execute(
        "SELECT * FROM time_entries WHERE task_id=? ORDER BY id", (task_id,)
    ).fetchall()
    done_count = sum(1 for s in subtasks if s["done"])
    time_total = sum(e["duration_seconds"] for e in time_entries)
    time_running = any(e["stopped_at"] is None for e in time_entries)
    result = task_dict(row, len(comments), len(attachments), len(subtasks), done_count, time_total, time_running)
    result["dependencies"] = {
        "blocked_by": [
            dict(dependency)
            for dependency in db.execute(
                """
                SELECT t.id, t.title, c.name AS column_name
                FROM task_dependencies d
                JOIN tasks t ON t.id = d.blocker_task_id
                JOIN columns c ON c.id = t.column_id
                WHERE d.blocked_task_id = ?
                ORDER BY t.title COLLATE NOCASE, t.id
                """,
                (task_id,),
            ).fetchall()
        ],
        "blocks": [
            dict(dependency)
            for dependency in db.execute(
                """
                SELECT t.id, t.title, c.name AS column_name
                FROM task_dependencies d
                JOIN tasks t ON t.id = d.blocked_task_id
                JOIN columns c ON c.id = t.column_id
                WHERE d.blocker_task_id = ?
                ORDER BY t.title COLLATE NOCASE, t.id
                """,
                (task_id,),
            ).fetchall()
        ],
    }
    result["comments"] = [comment_dict(c) for c in comments]
    result["attachments"] = [attachment_dict(a) for a in attachments]
    result["subtasks"] = [subtask_dict(s) for s in subtasks]
    result["time_entries"] = [time_entry_dict(e) for e in time_entries]
    return jsonify(result)


@app.route("/api/tasks/<int:task_id>/dependencies", methods=["POST"])
def add_task_dependency(task_id):
    data = request.get_json(force=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Ожидался объект с blocker_task_id"}), 400
    blocker_task_id = data.get("blocker_task_id")
    if isinstance(blocker_task_id, bool) or not isinstance(blocker_task_id, int):
        return jsonify({"error": "blocker_task_id должен быть целым числом"}), 400

    db = get_db()
    task = db.execute("SELECT id, board_id FROM tasks WHERE id=?", (task_id,)).fetchone()
    blocker = db.execute(
        "SELECT id, board_id FROM tasks WHERE id=?", (blocker_task_id,)
    ).fetchone()
    if not task or not blocker:
        return jsonify({"error": "Задача не найдена"}), 404
    if task_id == blocker_task_id:
        return jsonify({"error": "Задача не может зависеть от самой себя"}), 400
    if task["board_id"] != blocker["board_id"]:
        return jsonify({"error": "Связывать можно только задачи одной доски"}), 400
    if db.execute(
        "SELECT 1 FROM task_dependencies WHERE blocked_task_id=? AND blocker_task_id=?",
        (task_id, blocker_task_id),
    ).fetchone():
        return jsonify({"error": "Такая зависимость уже существует"}), 409

    creates_cycle = db.execute(
        """
        WITH RECURSIVE upstream(task_id) AS (
            SELECT blocker_task_id
            FROM task_dependencies
            WHERE blocked_task_id = ?
            UNION
            SELECT d.blocker_task_id
            FROM task_dependencies d
            JOIN upstream u ON d.blocked_task_id = u.task_id
        )
        SELECT 1 FROM upstream WHERE task_id = ? LIMIT 1
        """,
        (blocker_task_id, task_id),
    ).fetchone()
    if creates_cycle:
        return jsonify({"error": "Зависимость создаст цикл"}), 400

    db.execute(
        """
        INSERT INTO task_dependencies (blocked_task_id, blocker_task_id, created_at)
        VALUES (?, ?, ?)
        """,
        (task_id, blocker_task_id, now_iso()),
    )
    db.commit()
    return jsonify({"ok": True}), 201


@app.route(
    "/api/tasks/<int:task_id>/dependencies/<int:blocker_task_id>",
    methods=["DELETE"],
)
def delete_task_dependency(task_id, blocker_task_id):
    db = get_db()
    if not db.execute("SELECT 1 FROM tasks WHERE id=?", (task_id,)).fetchone():
        abort(404)
    deleted = db.execute(
        "DELETE FROM task_dependencies WHERE blocked_task_id=? AND blocker_task_id=?",
        (task_id, blocker_task_id),
    )
    if not deleted.rowcount:
        return jsonify({"error": "Зависимость не найдена"}), 404
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/tasks/<int:task_id>", methods=["PUT"])
def update_task(task_id):
    data = request.get_json(force=True)
    db = get_db()
    row = db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        abort(404)

    fields = {}
    for key in ("title", "description", "priority", "due_date", "recurrence"):
        if key in data:
            fields[key] = data[key]
    if "title" in fields:
        fields["title"] = (fields["title"] or "").strip()
        if not fields["title"]:
            return jsonify({"error": "Название задачи не может быть пустым"}), 400
    if "priority" in fields and fields["priority"] not in ("high", "medium", "normal", "low"):
        return jsonify({"error": "Неизвестный приоритет"}), 400
    if "recurrence" in fields and (
        not isinstance(fields["recurrence"], str)
        or fields["recurrence"] not in RECURRENCE_INTERVALS
    ):
        return jsonify({"error": "Неизвестный интервал повторения"}), 400
    if "due_date" in fields:
        checked_due = valid_due_date(fields["due_date"])
        if checked_due is None:
            return jsonify({"error": "Некорректная дата срока"}), 400
        fields["due_date"] = checked_due
    if "assignee_id" in data:
        fields["assignee_id"] = data["assignee_id"]
        if fields["assignee_id"] is not None and not any(
            user["id"] == fields["assignee_id"]
            for user in board_users(row["board_id"], db=db)
        ):
            return jsonify({"error": "Исполнитель не входит в эту доску"}), 400
    if "tags" in data:
        fields["tags"] = ",".join([t.strip() for t in (data["tags"] or []) if t.strip()])
    if "recurrence" in fields or "due_date" in fields:
        effective_recurrence = fields.get("recurrence", row["recurrence"])
        effective_due_date = fields.get("due_date", row["due_date"])
        fields["recurrence_day"] = (
            datetime.date.fromisoformat(effective_due_date).day
            if effective_recurrence == "monthly" and effective_due_date
            else None
        )

    if fields:
        # Форма задачи отправляет себя целиком, поэтому в ленту попадают только
        # те поля, которые действительно отличаются от сохранённых.
        changed = ", ".join(
            FIELD_LABELS.get(key, key)
            for key, value in fields.items()
            if key not in ("updated_at", "recurrence_day")
            and not same_value(row[key], value)
        )
        fields["updated_at"] = now_iso()
        set_clause = ", ".join(f"{k}=?" for k in fields)
        db.execute(f"UPDATE tasks SET {set_clause} WHERE id=?", (*fields.values(), task_id))
        if changed:
            log_event(
                row["board_id"], "task_updated",
                f"Задача «{row['title']}»: изменено — {changed}",
                db=db,
            )
        db.commit()

    row = db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    return jsonify(task_dict(row))


@app.route("/api/tasks/<int:task_id>", methods=["DELETE"])
def delete_task(task_id):
    db = get_db()
    atts = db.execute("SELECT * FROM attachments WHERE task_id=?", (task_id,)).fetchall()
    row = db.execute("SELECT board_id, title FROM tasks WHERE id=?", (task_id,)).fetchone()
    board_id = row["board_id"] if row else None
    title = row["title"] if row else ""
    paths = [os.path.join(ATTACH_DIR, a["stored_name"]) for a in atts]
    db.execute("DELETE FROM tasks WHERE id=?", (task_id,))
    log_event(board_id, "task_deleted", f"Задача «{title}» удалена", db=db)
    db.commit()
    for path in paths:
        if os.path.exists(path):
            os.remove(path)
    return jsonify({"ok": True})


@app.route("/api/tasks/<int:task_id>/move", methods=["POST"])
def move_task(task_id):
    """Move a task to a (possibly different) column at a given index, reindexing positions."""
    data = request.get_json(force=True)
    new_column_id = data.get("column_id")
    new_index = data.get("position", 0)
    db = get_db()
    task = db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        abort(404)
    target_column = db.execute(
        "SELECT board_id, is_done_state FROM columns WHERE id=?", (new_column_id,)
    ).fetchone()
    if not target_column:
        return jsonify({"error": "Колонка не найдена"}), 404
    old_column_id = task["column_id"]
    old_board_id = task["board_id"]
    new_board_id = target_column["board_id"]
    old_column = db.execute(
        "SELECT is_done_state FROM columns WHERE id=?", (old_column_id,)
    ).fetchone()
    if old_board_id != new_board_id and db.execute(
        """
        SELECT 1 FROM task_dependencies
        WHERE blocked_task_id=? OR blocker_task_id=? LIMIT 1
        """,
        (task_id, task_id),
    ).fetchone():
        return jsonify({
            "error": "Сначала удалите зависимости задачи, прежде чем переносить её на другую доску"
        }), 400

    # Pull ordered id list of the destination column, excluding the moving task
    dest_tasks = [
        r["id"] for r in db.execute(
            "SELECT id FROM tasks WHERE column_id=? AND id!=? ORDER BY position",
            (new_column_id, task_id),
        ).fetchall()
    ]
    new_index = max(0, min(new_index, len(dest_tasks)))
    dest_tasks.insert(new_index, task_id)

    db.execute(
        "UPDATE tasks SET board_id=?, column_id=? WHERE id=?",
        (new_board_id, new_column_id, task_id),
    )
    for i, tid in enumerate(dest_tasks):
        db.execute("UPDATE tasks SET position=? WHERE id=?", (i, tid))

    if old_column_id != new_column_id or old_board_id != new_board_id:
        # reindex the source column to close the gap
        src_tasks = [
            r["id"] for r in db.execute(
                "SELECT id FROM tasks WHERE column_id=? ORDER BY position", (old_column_id,)
            ).fetchall()
        ]
        for i, tid in enumerate(src_tasks):
            db.execute("UPDATE tasks SET position=? WHERE id=?", (i, tid))

    db.execute("UPDATE tasks SET updated_at=? WHERE id=?", (now_iso(), task_id))
    if old_board_id != new_board_id:
        target_board = db.execute("SELECT name FROM boards WHERE id=?", (new_board_id,)).fetchone()
        where = f"на доску «{target_board['name']}»" if target_board else "на другую доску"
        log_event(old_board_id, "task_moved", f"Задача «{task['title']}» перенесена {where}", db=db)
    else:
        target = db.execute("SELECT name FROM columns WHERE id=?", (new_column_id,)).fetchone()
        where = f"в «{target['name']}»" if target else "в другую колонку"
        log_event(old_board_id, "task_moved", f"Задача «{task['title']}» перенесена {where}", db=db)
    recurring_task_id = None
    if target_column["is_done_state"] and old_column and not old_column["is_done_state"]:
        recurring_task_id = create_next_recurring_task(db, task_id, old_column_id)
    db.commit()
    result = {"ok": True}
    if recurring_task_id:
        result["recurring_task_id"] = recurring_task_id
    return jsonify(result)


@app.route("/api/tasks/bulk-move", methods=["POST"])
def bulk_move_tasks():
    """Move all tasks matching a tag to a target board/column.

    If target_column_id is omitted, columns are mapped by name
    (task's current column name → matching column on target board).
    Falls back to the first non-done column on the target board.
    """
    data = request.get_json(force=True)
    tag = (data.get("tag") or "").strip()
    source_board_id = data.get("source_board_id")
    target_board_id = data.get("target_board_id")
    target_column_id = data.get("target_column_id")
    task_id_filter = data.get("task_id")

    if not source_board_id or not target_board_id:
        return jsonify({"error": "source_board_id и target_board_id обязательны"}), 400
    if not tag and not task_id_filter:
        return jsonify({"error": "tag или task_id обязателен"}), 400

    db = get_db()

    board = db.execute("SELECT id FROM boards WHERE id=?", (target_board_id,)).fetchone()
    if not board:
        return jsonify({"error": "Доска не найдена"}), 404

    source_board = db.execute("SELECT id FROM boards WHERE id=?", (source_board_id,)).fetchone()
    if not source_board:
        return jsonify({"error": "Исходная доска не найдена"}), 404

    target_columns = db.execute(
        "SELECT id, name, is_done_state FROM columns WHERE board_id=? ORDER BY position",
        (target_board_id,),
    ).fetchall()

    if target_column_id:
        column = db.execute(
            "SELECT id, is_done_state FROM columns WHERE id=? AND board_id=?",
            (target_column_id, target_board_id),
        ).fetchone()
        if not column:
            return jsonify({"error": "Колонка не найдена в указанной доске"}), 404
        col_map = {}
        fallback_col_id = target_column_id
    else:
        fallback_col = next(
            (c for c in target_columns if not c["is_done_state"]), target_columns[0]
        )
        fallback_col_id = fallback_col["id"]
        col_map = {c["name"]: c["id"] for c in target_columns}

    if task_id_filter:
        all_tasks = db.execute(
            "SELECT id, column_id FROM tasks WHERE id=? AND board_id=?",
            (task_id_filter, source_board_id),
        ).fetchall()
    else:
        all_tasks = db.execute(
            "SELECT id, column_id FROM tasks WHERE board_id=? AND ',' || tags || ',' LIKE ?",
            (source_board_id, f"%,{tag},%",),
        ).fetchall()

    task_ids = [r["id"] for r in all_tasks]
    moved_ids = set(task_ids)
    if source_board_id != target_board_id and moved_ids:
        dependencies = db.execute(
            """
            SELECT d.blocked_task_id, d.blocker_task_id
            FROM task_dependencies d
            JOIN tasks t ON t.id = d.blocked_task_id
            WHERE t.board_id = ?
            """,
            (source_board_id,),
        ).fetchall()
        if any(
            (dependency["blocked_task_id"] in moved_ids)
            != (dependency["blocker_task_id"] in moved_ids)
            for dependency in dependencies
        ):
            return jsonify({
                "error": "Нельзя переносить связанные задачи по отдельности на другую доску"
            }), 400

    source_columns = sorted(set(r["column_id"] for r in all_tasks))

    src_col_names = {}
    for col_id in source_columns:
        row = db.execute("SELECT name FROM columns WHERE id=?", (col_id,)).fetchone()
        if row:
            src_col_names[col_id] = row["name"]

    move_targets = []
    target_column_by_id = {column["id"]: column for column in target_columns}
    for task in all_tasks:
        if target_column_id:
            dest_col = target_column_id
        else:
            col_name = src_col_names.get(task["column_id"])
            dest_col = col_map.get(col_name, fallback_col_id) if col_name else fallback_col_id
        move_targets.append((task, dest_col))
        db.execute(
            "UPDATE tasks SET board_id=?, column_id=?, updated_at=? WHERE id=?",
            (target_board_id, dest_col, now_iso(), task["id"]),
        )

    for col_id in source_columns:
        src_tasks = [
            r["id"] for r in db.execute(
                "SELECT id FROM tasks WHERE column_id=? ORDER BY position", (col_id,)
            ).fetchall()
        ]
        for i, tid in enumerate(src_tasks):
            db.execute("UPDATE tasks SET position=? WHERE id=?", (i, tid))

    for col in target_columns:
        col_tasks = db.execute(
            "SELECT id FROM tasks WHERE column_id=? ORDER BY position", (col["id"],)
        ).fetchall()
        for i, t in enumerate(col_tasks):
            db.execute("UPDATE tasks SET position=? WHERE id=?", (i, t["id"]))

    source_column_states = {
        column["id"]: column["is_done_state"]
        for column in db.execute(
            "SELECT id, is_done_state FROM columns WHERE board_id=?",
            (source_board_id,),
        ).fetchall()
    }
    recurring_created = 0
    for task, dest_col in move_targets:
        target_state = target_column_by_id.get(dest_col)
        if (
            target_state
            and target_state["is_done_state"]
            and not source_column_states.get(task["column_id"], False)
        ):
            recurring_created += bool(
                create_next_recurring_task(db, task["id"], task["column_id"])
            )

    db.commit()

    result = {
        "moved": len(task_ids),
        "tag": tag,
        "target_board_id": target_board_id,
    }
    if recurring_created:
        result["recurring_created"] = recurring_created
    return jsonify(result)


# ============================================================
# Comments
# ============================================================
@app.route("/api/tasks/<int:task_id>/comments", methods=["POST"])
def add_comment(task_id):
    data = request.get_json(force=True)
    text = (data.get("text") or "").strip()
    if not text:
        return jsonify({"error": "text обязателен"}), 400
    db = get_db()
    task = db.execute("SELECT id FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        abort(404)
    cur = db.execute(
        "INSERT INTO comments (task_id, user_id, text, created_at) VALUES (?,?,?,?)",
        (task_id, actor_id(), text, now_iso()),
    )
    db.commit()
    row = db.execute("SELECT * FROM comments WHERE id=?", (cur.lastrowid,)).fetchone()
    return jsonify(comment_dict(row)), 201


@app.route("/api/comments/<int:comment_id>", methods=["PUT"])
def update_comment(comment_id):
    """Редактирование текста комментария."""
    data = request.get_json(force=True)
    text = (data.get("text") or "").strip()
    if not text:
        return jsonify({"error": "text обязателен"}), 400
    db = get_db()
    row = db.execute("SELECT id FROM comments WHERE id=?", (comment_id,)).fetchone()
    if not row:
        return jsonify({"error": "Комментарий не найден"}), 404
    db.execute("UPDATE comments SET text=? WHERE id=?", (text, comment_id))
    db.commit()
    updated = db.execute("SELECT * FROM comments WHERE id=?", (comment_id,)).fetchone()
    return jsonify(comment_dict(updated))


@app.route("/api/comments/<int:comment_id>", methods=["DELETE"])
def delete_comment(comment_id):
    db = get_db()
    db.execute("DELETE FROM comments WHERE id=?", (comment_id,))
    db.commit()
    return jsonify({"ok": True})


# ============================================================
# Attachments
# ============================================================
@app.route("/api/tasks/<int:task_id>/attachments", methods=["POST"])
def upload_attachment(task_id):
    db = get_db()
    task = db.execute("SELECT id FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        abort(404)
    if "file" not in request.files:
        return jsonify({"error": "Файл не передан"}), 400
    file = request.files["file"]
    if not file.filename:
        return jsonify({"error": "Пустое имя файла"}), 400

    # Имя приходит от клиента: убираем путь и служебные символы, иначе оно
    # попадёт в заголовок скачивания и в разметку как есть.
    original_name = safe_document_name(file.filename)
    if not original_name:
        return jsonify({"error": "Пустое имя файла"}), 400
    ext = os.path.splitext(original_name)[1]
    stored_name = f"{uuid.uuid4().hex}{ext}"
    dest_path = os.path.join(ATTACH_DIR, stored_name)
    file.save(dest_path)
    size = os.path.getsize(dest_path)

    cur = db.execute(
        """INSERT INTO attachments (task_id, filename, stored_name, size_bytes, uploaded_at)
           VALUES (?,?,?,?,?)""",
        (task_id, original_name, stored_name, size, now_iso()),
    )
    db.commit()
    row = db.execute("SELECT * FROM attachments WHERE id=?", (cur.lastrowid,)).fetchone()
    return jsonify(attachment_dict(row)), 201


# Типы, которые разрешено отдавать браузеру для показа в лайтбоксе
# (?inline=1), а не только скачиванием. HTML и SVG сюда не входят намеренно:
# встроенные в страницу приложения, они выполнили бы свой скрипт на том же
# origin и получили бы доступ к API.
INLINE_PREVIEW_MIMES = {"application/pdf"}


@app.route("/api/attachments/<int:att_id>/download")
def download_attachment(att_id):
    db = get_db()
    row = db.execute("SELECT * FROM attachments WHERE id=?", (att_id,)).fetchone()
    if not row:
        abort(404)
    mime = mimetypes.guess_type(row["filename"])[0] or "application/octet-stream"
    # ?inline=1 — превью в лайтбоксе: браузер рисует PDF во фрейме только при
    # Content-Disposition: inline, с attachment он молча скачивает файл.
    inline_preview = request.args.get("inline") == "1" and mime in INLINE_PREVIEW_MIMES
    return send_from_directory(
        ATTACH_DIR, row["stored_name"], as_attachment=not inline_preview,
        download_name=row["filename"], mimetype=mime,
    )


@app.route("/api/attachments/<int:att_id>", methods=["DELETE"])
def delete_attachment(att_id):
    db = get_db()
    row = db.execute("SELECT * FROM attachments WHERE id=?", (att_id,)).fetchone()
    if row:
        path = os.path.join(ATTACH_DIR, row["stored_name"])
        if os.path.exists(path):
            os.remove(path)
        db.execute("DELETE FROM attachments WHERE id=?", (att_id,))
        db.commit()
    return jsonify({"ok": True})


# ============================================================
# Subtasks
# ============================================================
@app.route("/api/tasks/<int:task_id>/subtasks", methods=["POST"])
def create_subtask(task_id):
    data = request.get_json(force=True)
    title = (data.get("title") or "").strip()
    if not title:
        return jsonify({"error": "title обязателен"}), 400
    db = get_db()
    task = db.execute("SELECT id FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        abort(404)
    max_pos = db.execute(
        "SELECT COALESCE(MAX(position), -1) m FROM subtasks WHERE task_id=?", (task_id,)
    ).fetchone()["m"]
    cur = db.execute(
        "INSERT INTO subtasks (task_id, title, done, position, created_at) VALUES (?,?,0,?,?)",
        (task_id, title, max_pos + 1, now_iso()),
    )
    db.commit()
    row = db.execute("SELECT * FROM subtasks WHERE id=?", (cur.lastrowid,)).fetchone()
    return jsonify(subtask_dict(row)), 201


@app.route("/api/subtasks/<int:subtask_id>", methods=["PUT"])
def update_subtask(subtask_id):
    data = request.get_json(force=True)
    db = get_db()
    row = db.execute("SELECT * FROM subtasks WHERE id=?", (subtask_id,)).fetchone()
    if not row:
        abort(404)
    fields = {}
    if "title" in data:
        title = (data["title"] or "").strip()
        if not title:
            return jsonify({"error": "title не может быть пустым"}), 400
        fields["title"] = title
    if "done" in data:
        fields["done"] = 1 if data["done"] else 0
    if fields:
        set_clause = ", ".join(f"{k}=?" for k in fields)
        db.execute(f"UPDATE subtasks SET {set_clause} WHERE id=?", (*fields.values(), subtask_id))
        db.commit()
    row = db.execute("SELECT * FROM subtasks WHERE id=?", (subtask_id,)).fetchone()
    return jsonify(subtask_dict(row))


@app.route("/api/subtasks/<int:subtask_id>", methods=["DELETE"])
def delete_subtask(subtask_id):
    db = get_db()
    db.execute("DELETE FROM subtasks WHERE id=?", (subtask_id,))
    db.commit()
    return jsonify({"ok": True})


# ============================================================
# Time tracking (тайм-трекинг на задачах)
# ============================================================
def _elapsed_seconds(started_at_iso, end=None):
    started = datetime.datetime.fromisoformat(started_at_iso)
    end = datetime.datetime.now() if end is None else end
    return max(0, int((end - started).total_seconds()))


@app.route("/api/tasks/<int:task_id>/timer/start", methods=["POST"])
def start_timer(task_id):
    """Запустить таймер на задаче. У каждого участника может быть
    только один активный таймер — чужие автоматически останавливаются."""
    user_id = actor_id()
    db = get_db()
    task = db.execute("SELECT id FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        abort(404)

    now = now_iso()
    # Останавливаем другие запущенные таймеры этого пользователя
    running = db.execute(
        "SELECT id, started_at FROM time_entries WHERE user_id IS ? AND stopped_at IS NULL",
        (user_id,),
    ).fetchall()
    for r in running:
        db.execute(
            "UPDATE time_entries SET stopped_at=?, duration_seconds=? WHERE id=?",
            (now, _elapsed_seconds(r["started_at"]), r["id"]),
        )

    cur = db.execute(
        """INSERT INTO time_entries (task_id, user_id, description, started_at, stopped_at, duration_seconds, created_at)
           VALUES (?,?,?,?,NULL,0,?)""",
        (task_id, user_id, "", now, now),
    )
    db.commit()
    row = db.execute("SELECT * FROM time_entries WHERE id=?", (cur.lastrowid,)).fetchone()
    return jsonify(time_entry_dict(row)), 201


@app.route("/api/tasks/<int:task_id>/timer/stop", methods=["POST"])
def stop_timer(task_id):
    """Остановить активный таймер задачи и зафиксировать длительность."""
    db = get_db()
    row = db.execute(
        "SELECT id FROM time_entries WHERE task_id=? AND stopped_at IS NULL ORDER BY id LIMIT 1",
        (task_id,),
    ).fetchone()
    if not row:
        return jsonify({"error": "На задаче нет запущенного таймера"}), 404

    now = datetime.datetime.now()
    entry = db.execute("SELECT * FROM time_entries WHERE id=?", (row["id"],)).fetchone()
    duration = _elapsed_seconds(entry["started_at"], now)
    db.execute(
        "UPDATE time_entries SET stopped_at=?, duration_seconds=? WHERE id=?",
        (now.isoformat(timespec="seconds"), duration, row["id"]),
    )
    db.commit()
    entry = db.execute("SELECT * FROM time_entries WHERE id=?", (row["id"],)).fetchone()
    return jsonify(time_entry_dict(entry))


@app.route("/api/time-entries/<int:entry_id>", methods=["DELETE"])
def delete_time_entry(entry_id):
    db = get_db()
    db.execute("DELETE FROM time_entries WHERE id=?", (entry_id,))
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/time-entries/<int:entry_id>", methods=["PUT"])
def update_time_entry(entry_id):
    """Ручное редактирование записи времени (длительность, описание, даты)."""
    data = request.get_json(force=True)
    db = get_db()
    row = db.execute("SELECT * FROM time_entries WHERE id=?", (entry_id,)).fetchone()
    if not row:
        abort(404)

    fields = {}
    if "description" in data:
        fields["description"] = data["description"] or ""
    if "duration_seconds" in data:
        try:
            seconds = int(data["duration_seconds"])
        except (TypeError, ValueError):
            return jsonify({"error": "Некорректная длительность"}), 400
        fields["duration_seconds"] = max(0, seconds)
    if "started_at" in data and data["started_at"]:
        fields["started_at"] = data["started_at"]
    if "stopped_at" in data:
        fields["stopped_at"] = data["stopped_at"] or None

    if fields:
        set_clause = ", ".join(f"{k}=?" for k in fields)
        db.execute(f"UPDATE time_entries SET {set_clause} WHERE id=?", (*fields.values(), entry_id))
        db.commit()

    row = db.execute("SELECT * FROM time_entries WHERE id=?", (entry_id,)).fetchone()
    return jsonify(time_entry_dict(row))


# ============================================================
# Участники и учётные записи
# ============================================================
@app.route("/api/users", methods=["GET"])
def list_users():
    """Список для выбора исполнителя: без почты и ролей.

    Заявки не показываем: пока суперадминистратор не подтвердил доступ,
    назначать на человека задачи не нужно.
    """
    db = get_db()
    board_id = request.args.get("board_id", type=int)
    user = current_user()
    if APP_EDITION == "personal":
        rows = db.execute(
            "SELECT * FROM users WHERE id=? AND approved_at IS NOT NULL",
            (user["id"],),
        ).fetchall()
    elif board_id:
        if not board_access(board_id, user=user, db=db):
            return jsonify({"error": "Доска не найдена"}), 404
        rows = board_users(board_id, user=user, db=db)
    elif user["role"] == "superadmin":
        rows = db.execute(
            "SELECT * FROM users WHERE approved_at IS NOT NULL ORDER BY id"
        ).fetchall()
    else:
        rows = db.execute(
            "SELECT * FROM users WHERE id=? AND approved_at IS NOT NULL",
            (user["id"],),
        ).fetchall()
    return jsonify([user_dict(r) for r in rows])


def _other_active_superadmins(db, user_id):
    """Защита от потери последнего действующего Супер админа в старых данных."""
    return db.execute(
        """SELECT COUNT(*) c FROM users
           WHERE role='superadmin' AND is_active=1 AND approved_at IS NOT NULL AND id != ?""",
        (user_id,),
    ).fetchone()["c"]


@app.route("/api/admin/users", methods=["GET"])
@superadmin_required
def admin_list_users():
    rows = get_db().execute("SELECT * FROM users ORDER BY id").fetchall()
    return jsonify([account_dict(r) for r in rows])


@app.route("/api/admin/security-events", methods=["GET"])
@superadmin_required
def admin_list_security_events():
    limit = request.args.get("limit", default=30, type=int) or 30
    limit = max(1, min(limit, 100))
    rows = get_db().execute(
        """SELECT e.*, actor.name AS actor_name, target.name AS target_name
             FROM security_events e
             LEFT JOIN users actor ON actor.id=e.actor_user_id
             LEFT JOIN users target ON target.id=e.target_user_id
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT ?""",
        (limit,),
    ).fetchall()
    return jsonify(
        [
            {
                "id": row["id"],
                "actor_user_id": row["actor_user_id"],
                "actor_name": row["actor_name"],
                "target_user_id": row["target_user_id"],
                "target_name": row["target_name"],
                "kind": row["kind"],
                "details": row["details"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]
    )


@app.route("/api/admin/users", methods=["POST"])
@superadmin_required
def admin_create_user():
    data = json_body()
    name = text_field(data, "name")
    email = text_field(data, "email").lower()
    password = text_field(data, "password", strip=False)
    role = data.get("role") or "member"
    problem = validate_account(name, email, password)
    if problem:
        return jsonify({"error": problem}), 400
    if role not in ROLES:
        return jsonify(
            {"error": "Создавать можно только учётные записи участника или администратора"}
        ), 400

    db = get_db()
    if _email_taken(db, email):
        return jsonify({"error": "Эта почта уже используется"}), 409
    user_id = _insert_user(
        db, name, email, hash_password(password), role, safe_color(data.get("color"), None)
    )
    log_security_event(db, "user_created", user_id, role)
    db.commit()
    row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    return jsonify(account_dict(row)), 201


@app.route("/api/admin/users/<int:user_id>/approve", methods=["POST"])
@superadmin_required
def admin_approve_user(user_id):
    """Подтвердить заявку: после этого человек войдёт своим паролем."""
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    if not row:
        return jsonify({"error": "Пользователь не найден"}), 404
    if not row["approved_at"]:
        db.execute("UPDATE users SET approved_at=? WHERE id=?", (now_iso(), user_id))
        log_security_event(db, "user_approved", user_id)
        db.commit()
        row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    return jsonify(account_dict(row))


@app.route("/api/admin/users/<int:user_id>", methods=["PUT"])
@superadmin_required
def admin_update_user(user_id):
    data = json_body()
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    if not row:
        return jsonify({"error": "Пользователь не найден"}), 404

    fields = {}
    if "name" in data:
        name = text_field(data, "name")
        problem = name_problem(name)
        if problem:
            return jsonify({"error": problem}), 400
        fields["name"] = name
    if "email" in data:
        email = text_field(data, "email").lower()
        problem = email_problem(email)
        if problem:
            return jsonify({"error": problem}), 400
        if _email_taken(db, email, user_id):
            return jsonify({"error": "Эта почта уже используется"}), 409
        fields["email"] = email
    if "role" in data:
        if data["role"] not in ROLES:
            return jsonify(
                {"error": "Супер админа нельзя назначить из списка ролей"}
            ), 400
        fields["role"] = data["role"]
    if "is_active" in data:
        if not isinstance(data["is_active"], bool):
            return jsonify({"error": "Активность задаётся true или false"}), 400
        fields["is_active"] = int(data["is_active"])
    if "color" in data:
        fields["color"] = safe_color(data["color"], safe_color(row["color"]))
    if not fields:
        return jsonify({"error": "Нечего сохранять"}), 400

    if user_id == current_user()["id"]:
        if fields.get("is_active") == 0:
            return jsonify({"error": "Нельзя отключить свою учётную запись"}), 400
        if "role" in fields and fields["role"] != row["role"]:
            return jsonify({"error": "Нельзя изменить свою роль"}), 400

    loses_superadmin = row["role"] == "superadmin" and bool(row["is_active"]) and (
        fields.get("role", row["role"]) != "superadmin"
        or not fields.get("is_active", row["is_active"])
    )
    if loses_superadmin and not _other_active_superadmins(db, user_id):
        return jsonify({"error": "Нельзя оставить систему без суперадминистратора"}), 400

    set_clause = ", ".join(f"{k}=?" for k in fields)
    db.execute(f"UPDATE users SET {set_clause} WHERE id=?", (*fields.values(), user_id))
    if "role" in fields and fields["role"] != row["role"]:
        log_security_event(
            db, "role_changed", user_id, f"{row['role']}:{fields['role']}"
        )
    if fields.get("is_active") == 0 and row["is_active"]:
        db.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
        log_security_event(db, "user_deactivated", user_id)
    elif fields.get("is_active") == 1 and not row["is_active"]:
        log_security_event(db, "user_activated", user_id)
    db.commit()
    row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    return jsonify(account_dict(row))


@app.route("/api/admin/superadmin/transfer", methods=["POST"])
@superadmin_required
def admin_transfer_superadmin():
    data = json_body()
    target_user_id = data.get("target_user_id")
    if type(target_user_id) is not int or target_user_id <= 0:
        return jsonify({"error": "Выберите учётную запись"}), 400
    password = text_field(data, "current_password", strip=False)
    actor_id_value = current_user()["id"]
    attempt_slot = ("superadmin-transfer", actor_id_value)
    delay = _reserve_attempt(attempt_slot, PASSWORD_ATTEMPT_LIMIT)
    if delay:
        return _too_many_attempts("передачи полномочий", delay)

    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    actor = db.execute(
        "SELECT * FROM users WHERE id=? AND role='superadmin' AND is_active=1 AND approved_at IS NOT NULL",
        (actor_id_value,),
    ).fetchone()
    if not actor:
        db.rollback()
        return jsonify({"error": "Передать права может только действующий Супер админ"}), 403
    if not verify_password(password, actor["password_hash"]):
        db.rollback()
        return jsonify({"error": "Текущий пароль неверен"}), 403
    target = db.execute(
        "SELECT * FROM users WHERE id=?",
        (target_user_id,),
    ).fetchone()
    if not target:
        db.rollback()
        return jsonify({"error": "Пользователь не найден"}), 404
    if target_user_id == actor_id_value:
        db.rollback()
        return jsonify({"error": "Вы уже являетесь Супер админом"}), 400
    if (
        target["role"] not in ROLES
        or not target["is_active"]
        or target["approved_at"] is None
        or not target["email"]
        or not target["password_hash"]
    ):
        db.rollback()
        return jsonify(
            {
                "error": (
                    "Передать права можно только активной подтверждённой учётной записи "
                    "с почтой и паролем"
                )
            }
        ), 400

    db.execute("UPDATE users SET role='admin' WHERE id=?", (actor_id_value,))
    promoted = db.execute(
        """UPDATE users SET role='superadmin'
           WHERE id=? AND role IN ('admin', 'member')
             AND is_active=1 AND approved_at IS NOT NULL""",
        (target_user_id,),
    )
    if promoted.rowcount != 1:
        db.rollback()
        return jsonify({"error": "Не удалось передать права; обновите список пользователей"}), 409
    db.execute("DELETE FROM auth_sessions WHERE user_id=?", (target_user_id,))
    log_security_event(
        db, "superadmin_transferred", target_user_id, "Передача полномочий подтверждена паролем"
    )
    db.commit()
    _reset_attempts(attempt_slot)
    return jsonify({"ok": True, "role": "admin", "target_user_id": target_user_id})


@app.route("/api/admin/users/<int:user_id>/password", methods=["POST"])
@superadmin_required
def admin_reset_password(user_id):
    data = json_body()
    password = text_field(data, "password", strip=False)
    problem = password_problem(password)
    if problem:
        return jsonify({"error": problem}), 400
    db = get_db()
    if not db.execute("SELECT 1 FROM users WHERE id=?", (user_id,)).fetchone():
        return jsonify({"error": "Пользователь не найден"}), 404
    if user_id == current_user()["id"]:
        return jsonify(
            {"error": "Свой пароль меняется через «Сменить пароль»"}
        ), 400
    # Старые сессии больше не действуют: пароль сменил суперадминистратор.
    _store_password(db, user_id, password)
    log_security_event(db, "password_reset", user_id)
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/admin/users/<int:user_id>", methods=["DELETE"])
@superadmin_required
def admin_delete_user(user_id):
    me = current_user()
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    if not row:
        return jsonify({"error": "Пользователь не найден"}), 404
    if user_id == me["id"]:
        return jsonify({"error": "Нельзя удалить свою учётную запись"}), 400
    if row["role"] == "superadmin" and row["is_active"] and not _other_active_superadmins(db, user_id):
        return jsonify({"error": "Нельзя оставить систему без суперадминистратора"}), 400
    log_security_event(db, "user_deleted", user_id)
    db.execute("UPDATE tasks SET assignee_id=NULL WHERE assignee_id=?", (user_id,))
    db.execute("UPDATE comments SET user_id=NULL WHERE user_id=?", (user_id,))
    db.execute("UPDATE project_updates SET user_id=NULL WHERE user_id=?", (user_id,))
    db.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
    db.execute("DELETE FROM users WHERE id=?", (user_id,))
    db.commit()
    return jsonify({"ok": True})


# ============================================================
# Entrypoint
# ============================================================
if __name__ == "__main__":
    try:
        init_db()
    except DatabaseStartupError as exc:
        print(f"[QuestLog] {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    start_backup_scheduler(DB_PATH, ATTACH_DIR, DOC_DIR, BACKUP_DIR)
    port = int(os.environ.get("TASKBOARD_PORT", "8420"))
    print(f"QuestLog запущен: http://127.0.0.1:{port}")
    print(f"Данные хранятся в: {APP_DIR}")
    app.run(host="127.0.0.1", port=port, debug=False)
