"""Portable, validated backups for the local QuestLog data directory."""

from __future__ import annotations

import datetime
import json
import os
import shutil
import sqlite3
import tempfile
import threading
import zipfile
from contextlib import closing
from pathlib import Path, PurePosixPath

MANIFEST_NAME = "manifest.json"
DATABASE_NAME = "taskboard.db"
AUTO_PREFIX = "questlog-auto-"
AUTO_BACKUP_RETENTION = 7
MAX_BACKUP_BYTES = 1024 * 1024 * 1024
MAX_BACKUP_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024
BACKUP_LOCK = threading.RLock()
_scheduler_started = False
_scheduler_lock = threading.Lock()


def _add_directory(archive: zipfile.ZipFile, root: Path, archive_prefix: str) -> None:
    if not root.is_dir():
        return
    for directory, names, filenames in os.walk(root, followlinks=False):
        names[:] = [name for name in names if not (Path(directory) / name).is_symlink()]
        for filename in filenames:
            path = Path(directory) / filename
            if path.is_symlink():
                continue
            relative = path.relative_to(root).as_posix()
            archive.write(path, f"{archive_prefix}/{relative}")


def create_backup(
    db_path: str | Path,
    attachments_dir: str | Path,
    documents_dir: str | Path,
    destination: str | Path,
) -> Path:
    """Create a consistent SQLite snapshot and package it with stored files."""
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with BACKUP_LOCK:
        work_dir = Path(tempfile.mkdtemp(prefix="questlog-backup-", dir=destination.parent))
        db_snapshot = work_dir / DATABASE_NAME
        archive_temp = work_dir / "backup.zip"
        try:
            source = sqlite3.connect(str(db_path), timeout=10)
            try:
                with closing(sqlite3.connect(str(db_snapshot))) as snapshot:
                    source.backup(snapshot)
            finally:
                source.close()

            manifest = {
                "format": "questlog-backup",
                "version": 1,
                "created_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
            }
            with zipfile.ZipFile(
                archive_temp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6
            ) as archive:
                archive.writestr(MANIFEST_NAME, json.dumps(manifest, ensure_ascii=False))
                archive.write(db_snapshot, DATABASE_NAME)
                _add_directory(archive, Path(attachments_dir), "attachments")
                _add_directory(archive, Path(documents_dir), "documents")
            os.replace(archive_temp, destination)
            return destination
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)


def create_automatic_backup(
    db_path: str | Path,
    attachments_dir: str | Path,
    documents_dir: str | Path,
    backup_dir: str | Path,
    *,
    today: datetime.date | None = None,
) -> Path | None:
    """Make at most one startup backup per calendar day and retain seven."""
    today = today or datetime.date.today()
    backup_dir = Path(backup_dir)
    backup_dir.mkdir(parents=True, exist_ok=True)
    with BACKUP_LOCK:
        existing = sorted(backup_dir.glob(f"{AUTO_PREFIX}{today.isoformat()}-*.zip"))
        if existing:
            return None
        stamp = datetime.datetime.now().strftime("%H%M%S")
        destination = backup_dir / f"{AUTO_PREFIX}{today.isoformat()}-{stamp}.zip"
        # create_backup shares this lock; release it while the archive is made.
    result = create_backup(db_path, attachments_dir, documents_dir, destination)
    with BACKUP_LOCK:
        backups = sorted(
            backup_dir.glob(f"{AUTO_PREFIX}*.zip"),
            key=lambda path: (path.stat().st_mtime_ns, path.name),
            reverse=True,
        )
        for stale in backups[AUTO_BACKUP_RETENTION:]:
            stale.unlink()
    return result


def start_backup_scheduler(
    db_path: str | Path,
    attachments_dir: str | Path,
    documents_dir: str | Path,
    backup_dir: str | Path,
) -> None:
    """Run a daily automatic backup without delaying the local server startup."""
    global _scheduler_started
    with _scheduler_lock:
        if _scheduler_started:
            return
        _scheduler_started = True

    def run() -> None:
        import logging

        while True:
            try:
                create_automatic_backup(db_path, attachments_dir, documents_dir, backup_dir)
            except (OSError, sqlite3.Error, zipfile.BadZipFile):
                logging.getLogger(__name__).exception("Не удалось создать резервную копию QuestLog")
            threading.Event().wait(24 * 60 * 60)

    threading.Thread(target=run, name="questlog-backup", daemon=True).start()


def _validate_archive(archive: zipfile.ZipFile, staging_dir: Path) -> tuple[Path, Path, Path]:
    infos = archive.infolist()
    if len(infos) > 100_000:
        raise ValueError("В архиве слишком много файлов")
    total_size = sum(info.file_size for info in infos)
    if total_size > MAX_BACKUP_UNPACKED_BYTES:
        raise ValueError("Распакованный архив превышает допустимый размер")

    names: set[str] = set()
    for info in infos:
        name = info.filename
        path = PurePosixPath(name)
        raw_parts = name.split("/")
        if (
            not name
            or "\\" in name
            or path.is_absolute()
            or any(part in ("", ".", "..") for part in raw_parts)
            or any(
                any(char in part for char in '<>:"|?*')
                or part.endswith((" ", "."))
                for part in raw_parts
            )
            or name in names
            or info.flag_bits & 0x1
        ):
            raise ValueError("В архиве обнаружен недопустимый путь или повтор файла")
        names.add(name)

    if MANIFEST_NAME not in names or DATABASE_NAME not in names:
        raise ValueError("Это не резервная копия QuestLog")
    manifest_info = next(info for info in infos if info.filename == MANIFEST_NAME)
    if manifest_info.file_size > 16 * 1024:
        raise ValueError("Манифест резервной копии слишком большой")
    try:
        manifest = json.loads(archive.read(MANIFEST_NAME))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError("Повреждён манифест резервной копии") from exc
    if (
        not isinstance(manifest, dict)
        or manifest.get("format") != "questlog-backup"
        or manifest.get("version") != 1
    ):
        raise ValueError("Формат резервной копии не поддерживается")

    allowed_tables = {"attachments", "documents"}
    for name in names - {MANIFEST_NAME, DATABASE_NAME}:
        path = PurePosixPath(name)
        if len(path.parts) < 2 or path.parts[0] not in allowed_tables:
            raise ValueError("В архиве есть неизвестные данные")
        if path.parts[0] == "attachments" and len(path.parts) != 2:
            raise ValueError("Недопустимая структура вложений")
        if path.parts[0] == "documents" and (
            len(path.parts) != 3 or not path.parts[1].isdigit()
        ):
            raise ValueError("Недопустимая структура документов")

    total_copied = 0
    for name in names:
        target = staging_dir.joinpath(*PurePosixPath(name).parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        with archive.open(name) as source, target.open("wb") as output:
            copied = 0
            while chunk := source.read(1024 * 1024):
                copied += len(chunk)
                total_copied += len(chunk)
                if total_copied > MAX_BACKUP_UNPACKED_BYTES:
                    raise ValueError("Распакованный архив превышает допустимый размер")
                output.write(chunk)
            if copied != archive.getinfo(name).file_size:
                raise ValueError("Размер файла в архиве не совпадает с манифестом ZIP")

    db_snapshot = staging_dir / DATABASE_NAME
    connection = sqlite3.connect(str(db_snapshot))
    try:
        result = connection.execute("PRAGMA integrity_check").fetchone()
        if not result or result[0] != "ok":
            raise ValueError("База данных в резервной копии повреждена")
        tables = {
            row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        required = {"users", "boards", "columns", "tasks", "attachments", "project_documents"}
        if not required.issubset(tables):
            raise ValueError("В резервной копии отсутствуют основные таблицы QuestLog")
        if connection.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("В резервной копии нарушены связи базы данных")
        expected_files = set()
        for table, column in (("attachments", "stored_name"), ("project_documents", "stored_name")):
            parent_column = "task_id" if table == "attachments" else "board_id"
            for stored_name, parent_id in connection.execute(
                f"SELECT {column}, {parent_column} FROM {table}"
            ):
                if (
                    not stored_name
                    or Path(stored_name).name != stored_name
                    or stored_name in (".", "..")
                    or stored_name.endswith((" ", "."))
                    or "/" in stored_name
                    or "\\" in stored_name
                    or any(char in stored_name for char in '<>:"|?*')
                ):
                    raise ValueError("В базе найдены небезопасные имена файлов")
                parent = str(parent_id) if table == "project_documents" else ""
                expected_files.add(
                    f"{'documents/' + parent if parent else 'attachments'}/{stored_name}"
                )
        archived_files = names - {MANIFEST_NAME, DATABASE_NAME}
        # Сверяем в обе стороны: лишний файл не должен попасть на диск,
        # а пропущенный оставил бы в базе ссылки на несуществующие файлы.
        if expected_files - archived_files:
            raise ValueError("В архиве не хватает файлов из базы данных")
        if not archived_files.issubset(expected_files):
            raise ValueError("В архиве есть файлы, отсутствующие в базе данных")
    finally:
        connection.close()

    attachments = staging_dir / "attachments"
    documents = staging_dir / "documents"
    attachments.mkdir(exist_ok=True)
    documents.mkdir(exist_ok=True)
    return db_snapshot, attachments, documents


def restore_backup(
    uploaded_archive,
    db_path: str | Path,
    attachments_dir: str | Path,
    documents_dir: str | Path,
    backup_dir: str | Path,
    database_migration=None,
) -> None:
    """Validate and restore all backup contents, preserving rollback data."""
    app_dir = Path(db_path).parent
    app_dir.mkdir(parents=True, exist_ok=True)
    with BACKUP_LOCK:
        staging_dir = Path(tempfile.mkdtemp(prefix="questlog-restore-", dir=app_dir))
        old_attachments = staging_dir / "previous-attachments"
        old_documents = staging_dir / "previous-documents"
        previous_db = staging_dir / "previous.db"
        live_db = sqlite3.connect(str(db_path), timeout=10)
        try:
            archive_path = staging_dir / "uploaded.zip"
            if isinstance(uploaded_archive, (str, Path)):
                shutil.copyfile(uploaded_archive, archive_path)
            else:
                uploaded_archive.save(archive_path)
            if archive_path.stat().st_size > MAX_BACKUP_BYTES:
                raise ValueError("Файл резервной копии слишком большой")
            with zipfile.ZipFile(archive_path) as archive:
                snapshot, new_attachments, new_documents = _validate_archive(archive, staging_dir)

            safety_backup = Path(backup_dir) / (
                f"questlog-before-restore-{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}.zip"
            )
            create_backup(db_path, attachments_dir, documents_dir, safety_backup)

            with closing(sqlite3.connect(str(previous_db))) as previous:
                live_db.backup(previous)

            attachments_dir = Path(attachments_dir)
            documents_dir = Path(documents_dir)
            attachments_dir.parent.mkdir(parents=True, exist_ok=True)
            documents_dir.parent.mkdir(parents=True, exist_ok=True)
            moved_old_attachments = moved_old_documents = False
            installed_attachments = installed_documents = False
            try:
                if attachments_dir.exists():
                    os.replace(attachments_dir, old_attachments)
                    moved_old_attachments = True
                if documents_dir.exists():
                    os.replace(documents_dir, old_documents)
                    moved_old_documents = True
                os.replace(new_attachments, attachments_dir)
                installed_attachments = True
                os.replace(new_documents, documents_dir)
                installed_documents = True

                with closing(sqlite3.connect(str(snapshot))) as source:
                    source.backup(live_db)
                if database_migration is not None:
                    database_migration(live_db)
                live_db.commit()
            except Exception:
                try:
                    with closing(sqlite3.connect(str(previous_db))) as source:
                        source.backup(live_db)
                    live_db.commit()
                finally:
                    if installed_attachments:
                        shutil.rmtree(attachments_dir)
                    if installed_documents:
                        shutil.rmtree(documents_dir)
                    if moved_old_attachments:
                        os.replace(old_attachments, attachments_dir)
                    if moved_old_documents:
                        os.replace(old_documents, documents_dir)
                raise
        finally:
            live_db.close()
            shutil.rmtree(staging_dir, ignore_errors=True)
