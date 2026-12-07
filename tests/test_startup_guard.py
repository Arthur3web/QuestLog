"""Тесты страховки перед миграцией схемы (server.init_db).

Проверяют: обязательный снимок базы создаётся до migrate_db, PRAGMA
quick_check останавливает старт на повреждённой базе, а сообщение об
отказе содержит путь к последней резервной копии.
"""

import os
import sqlite3
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402  — импорт после правки sys.path


@pytest.fixture()
def isolated_paths(tmp_path, monkeypatch):
    attach_dir = tmp_path / "attachments"
    attach_dir.mkdir()
    doc_dir = tmp_path / "documents"
    doc_dir.mkdir()
    monkeypatch.setattr(server, "APP_DIR", str(tmp_path))
    monkeypatch.setattr(server, "DB_PATH", str(tmp_path / "taskboard.db"))
    monkeypatch.setattr(server, "ATTACH_DIR", str(attach_dir))
    monkeypatch.setattr(server, "DOC_DIR", str(doc_dir))
    monkeypatch.setattr(server, "BACKUP_DIR", str(tmp_path / "backups"))
    return tmp_path


def snapshots():
    return sorted(Path(server.BACKUP_DIR).glob(f"{server.PRE_MIGRATE_PREFIX}*.db"))


def test_schema_error_is_wrapped_with_full_backup(isolated_paths, monkeypatch):
    server.init_db()
    full_path = Path(server.BACKUP_DIR) / "questlog-auto-schema.zip"
    server.create_backup(
        server.DB_PATH, server.ATTACH_DIR, server.DOC_DIR, full_path
    )

    def broken_schema():
        raise sqlite3.OperationalError("near CREATE TABLE: syntax error")

    monkeypatch.setattr(server, "_init_db_impl", broken_schema)
    with pytest.raises(server.DatabaseStartupError) as caught:
        server.init_db()

    message = str(caught.value)
    assert "Не удалось подготовить базу" in message
    assert "CREATE TABLE" in message
    assert "Сервер не запущен" in message
    assert str(full_path) in message


def _track_connections(monkeypatch):
    tracked = []
    real_connect = sqlite3.connect

    def tracking_connect(*args, **kwargs):
        conn = real_connect(*args, **kwargs)
        tracked.append(conn)
        return conn

    monkeypatch.setattr(server.sqlite3, "connect", tracking_connect)
    return tracked


def _assert_closed(conn):
    with pytest.raises(sqlite3.ProgrammingError):
        conn.execute("SELECT 1")


def test_schema_error_closes_connection(isolated_paths, monkeypatch):
    class BrokenSchemaConnection:
        row_factory = None

        def __init__(self):
            self.closed = False

        def executescript(self, _sql):
            raise sqlite3.OperationalError("синтаксис схемы сломан")

        def rollback(self):
            pass

        def close(self):
            self.closed = True

    connection = BrokenSchemaConnection()
    monkeypatch.setattr(server.sqlite3, "connect", lambda _path: connection)

    with pytest.raises(server.DatabaseStartupError) as caught:
        server.init_db()

    assert "Не удалось создать схему базы" in str(caught.value)
    assert connection.closed


def test_seed_error_closes_connection(isolated_paths, monkeypatch):
    monkeypatch.setattr(server, "DEFAULT_COLORS", [])
    tracked = _track_connections(monkeypatch)

    with pytest.raises(server.DatabaseStartupError) as caught:
        server.init_db()

    assert "Не удалось заполнить базу" in str(caught.value)
    assert tracked
    for conn in tracked:
        _assert_closed(conn)


def test_first_run_creates_no_snapshot(isolated_paths):
    server.init_db()
    assert not snapshots()


def test_corrupt_database_stops_startup(isolated_paths):
    db_path = Path(server.DB_PATH)
    db_path.write_bytes(b"this is not a sqlite database")

    with pytest.raises(server.DatabaseStartupError) as caught:
        server.init_db()

    message = str(caught.value)
    assert "PRAGMA quick_check" in message
    assert "Сервер не запущен" in message
    # Повреждённый файл не перезаписывается: иначе данные уже не вернуть.
    assert db_path.read_bytes() == b"this is not a sqlite database"


def test_snapshot_is_made_before_failed_migration(isolated_paths, monkeypatch):
    server.init_db()  # первая схема и данные
    before = snapshots()
    assert not before

    full_path = Path(server.BACKUP_DIR) / "questlog-auto-before.zip"
    server.create_backup(
        server.DB_PATH, server.ATTACH_DIR, server.DOC_DIR, full_path
    )

    def broken_migration(_conn):
        raise RuntimeError("миграция упала")

    monkeypatch.setattr(server, "migrate_db", broken_migration)
    with pytest.raises(server.DatabaseStartupError) as caught:
        server.init_db()

    message = str(caught.value)
    created = snapshots()
    assert len(created) == 1
    assert created[0].suffix == ".db"
    assert "Не удалось обновить базу" in message
    assert "Сервер не запущен" in message
    # Для восстановления показываем последнюю полную ZIP-копию, а не снимок.
    assert str(full_path) in message
    assert str(created[0]) not in message
    # Снимок — именно база SQLite, без вложений и полного архива.
    with sqlite3.connect(str(created[0])) as db:
        assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        assert db.execute("SELECT COUNT(*) FROM users").fetchone()[0] > 0


def test_keeps_only_seven_database_snapshots(isolated_paths):
    server.init_db()
    backup_dir = Path(server.BACKUP_DIR)
    backup_dir.mkdir(parents=True, exist_ok=True)

    old_snapshots = []
    for index in range(1, 8):
        path = backup_dir / f"{server.PRE_MIGRATE_PREFIX}old-{index}.db"
        path.write_bytes(b"old snapshot")
        os.utime(path, (index, index))
        old_snapshots.append(path)

    full_backup = backup_dir / "questlog-auto-full.zip"
    full_backup.write_bytes(b"full backup")

    server._snapshot_before_migration()
    remaining = snapshots()
    newest = max(remaining, key=lambda path: (path.stat().st_mtime_ns, path.name))

    assert len(remaining) == server.PRE_MIGRATE_RETENTION == 7
    assert old_snapshots[0] not in remaining
    assert old_snapshots[1] in remaining
    assert newest in remaining
    # Удаляются только .db-снимки; полный ZIP остаётся нетронутым.
    assert full_backup.exists()
    assert full_backup.read_bytes() == b"full backup"


def test_latest_backup_path_returns_newest(isolated_paths):
    backup_dir = Path(server.BACKUP_DIR)
    backup_dir.mkdir(parents=True)
    older = backup_dir / "questlog-auto-old.zip"
    newer = backup_dir / "questlog-auto-new.zip"
    older.write_bytes(b"")
    newer.write_bytes(b"")
    os.utime(older, (1_000_000, 1_000_000))
    os.utime(newer, (2_000_000, 2_000_000))
    db_snapshot = backup_dir / f"{server.PRE_MIGRATE_PREFIX}new.db"
    db_snapshot.write_bytes(b"")
    os.utime(db_snapshot, (3_000_000, 3_000_000))

    # Снимки базы не подменяют полную ZIP-копию для восстановления.
    assert server.latest_backup_path() == str(newer)


def test_latest_backup_path_is_empty_without_backups(isolated_paths):
    assert server.latest_backup_path() == ""
