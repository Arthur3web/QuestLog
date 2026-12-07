"""Фикстуры тестов API QuestLog.

Тесты работают на временной базе: server.py держит пути к ней в константах
DB_PATH и ATTACH_DIR, поэтому подменяем их до первого обращения к БД и
заводим схему через init_db(). Данные пользователя в ~/.questlog не
затрагиваются.

`client` уже вошёл суперадминистратором: почти всем тестам нужен доступ к API.
Проверки входа и первого запуска берут `bare_client` — чистую базу без
учётных записей.
"""

import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Existing API tests exercise the full team-enabled Corporate behavior.
os.environ["QUESTLOG_EDITION"] = "corporate"

import server  # noqa: E402  — импорт после правки sys.path

ADMIN_ACCOUNT = {
    "name": "Админ",
    "email": "admin@example.com",
    "password": "questlog-pass",
}
PASSWORD = ADMIN_ACCOUNT["password"]


def _test_client(tmp_path, monkeypatch):
    attach_dir = tmp_path / "attachments"
    attach_dir.mkdir()
    doc_dir = tmp_path / "documents"
    doc_dir.mkdir()
    monkeypatch.setattr(server, "APP_DIR", str(tmp_path))
    monkeypatch.setattr(server, "DB_PATH", str(tmp_path / "test.db"))
    monkeypatch.setattr(server, "ATTACH_DIR", str(attach_dir))
    monkeypatch.setattr(server, "DOC_DIR", str(doc_dir))
    monkeypatch.setattr(server, "BACKUP_DIR", str(tmp_path / "backups"))
    server.init_db()
    server.app.config.update(TESTING=True)
    return server.app.test_client()


@pytest.fixture(autouse=True)
def _reset_auth_attempts():
    """Счётчики перебора живут в памяти процесса — между тестами их чистим."""
    with server._ATTEMPTS_LOCK:
        server._ATTEMPTS.clear()
    yield
    with server._ATTEMPTS_LOCK:
        server._ATTEMPTS.clear()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    """Flask-клиент на временной базе, вошедший суперадминистратором."""
    with _test_client(tmp_path, monkeypatch) as test_client:
        response = test_client.post("/api/auth/register", json=ADMIN_ACCOUNT)
        assert response.status_code == 201, response.get_json()
        yield test_client


@pytest.fixture()
def bare_client(tmp_path, monkeypatch):
    """Чистая база без учётных записей — для проверок первого запуска."""
    with _test_client(tmp_path, monkeypatch) as test_client:
        yield test_client


@pytest.fixture()
def personal_client(tmp_path, monkeypatch):
    """Чистая база Personal без аккаунта и внутреннего входа."""
    monkeypatch.setattr(server, "APP_EDITION", "personal")
    with _test_client(tmp_path, monkeypatch) as test_client:
        yield test_client


@pytest.fixture()
def fresh_client(client):
    """Второй клиент на той же базе — как новая вкладка браузера."""
    fresh = server.app.test_client()
    response = fresh.post(
        "/api/auth/login",
        json={"email": ADMIN_ACCOUNT["email"], "password": PASSWORD},
    )
    assert response.status_code == 200, response.get_json()
    return fresh


@pytest.fixture()
def admin_id(client):
    return client.get("/api/auth/status").get_json()["user"]["id"]


@pytest.fixture()
def make_user(client):
    """Создать учётную запись через API управления доступом."""
    created = 0

    def _make(name="Коллега", email=None, password=PASSWORD, role="member", color=None):
        nonlocal created
        created += 1
        payload = {
            "name": name,
            "email": email or f"user{created}@example.com",
            "password": password,
            "role": role,
        }
        if color:
            payload["color"] = color
        response = client.post("/api/admin/users", json=payload)
        assert response.status_code == 201, response.get_json()
        return response.get_json()

    return _make


@pytest.fixture()
def board(client):
    """Первая (засеянная) доска и её колонки по именам."""
    board_id = client.get("/api/boards").get_json()[0]["id"]
    state = client.get(f"/api/state?board_id={board_id}").get_json()
    columns = {column["name"]: column["id"] for column in state["columns"]}
    return board_id, columns
