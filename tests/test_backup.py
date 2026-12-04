import io
import json
import zipfile
from pathlib import Path

import backup
import server


def make_task(client, board_id, column_id, title="Задача"):
    return client.post(
        "/api/tasks",
        json={"board_id": board_id, "column_id": column_id, "title": title},
    ).get_json()


def test_download_backup_contains_database_and_files(client, board):
    board_id, columns = board
    task = make_task(client, board_id, columns["Бэклог"])
    attachment = client.post(
        f"/api/tasks/{task['id']}/attachments",
        data={"file": (io.BytesIO(b"attachment bytes"), "note.txt")},
        content_type="multipart/form-data",
    ).get_json()
    with server.app.app_context():
        attachment_name = server.get_db().execute(
            "SELECT stored_name FROM attachments WHERE id=?", (attachment["id"],)
        ).fetchone()["stored_name"]
    document = client.post(
        f"/api/boards/{board_id}/documents",
        data={"file": (io.BytesIO(b"document bytes"), "plan.txt")},
        content_type="multipart/form-data",
    ).get_json()
    with server.app.app_context():
        document_name = server.get_db().execute(
            "SELECT stored_name FROM project_documents WHERE id=?", (document["id"],)
        ).fetchone()["stored_name"]

    response = client.post("/api/backups")
    assert response.status_code == 200
    assert response.headers["Content-Disposition"].startswith("attachment")
    with zipfile.ZipFile(io.BytesIO(response.data)) as archive:
        assert json.loads(archive.read("manifest.json"))["format"] == "questlog-backup"
        assert "taskboard.db" in archive.namelist()
        assert f"attachments/{attachment_name}" in archive.namelist()
        assert f"documents/{board_id}/{document_name}" in archive.namelist()
    response.close()


def test_restore_replaces_database_and_restores_files(client, board):
    board_id, columns = board
    task = make_task(client, board_id, columns["Бэклог"], "Сохранённая задача")
    attachment = client.post(
        f"/api/tasks/{task['id']}/attachments",
        data={"file": (io.BytesIO(b"saved attachment"), "saved.txt")},
        content_type="multipart/form-data",
    ).get_json()
    with server.app.app_context():
        attachment_name = server.get_db().execute(
            "SELECT stored_name FROM attachments WHERE id=?", (attachment["id"],)
        ).fetchone()["stored_name"]
    document = client.post(
        f"/api/boards/{board_id}/documents",
        data={"file": (io.BytesIO(b"saved document"), "saved.md")},
        content_type="multipart/form-data",
    ).get_json()
    with server.app.app_context():
        document_name = server.get_db().execute(
            "SELECT stored_name FROM project_documents WHERE id=?", (document["id"],)
        ).fetchone()["stored_name"]
    archive = client.post("/api/backups")
    backup_bytes = archive.data
    archive.close()

    client.put(f"/api/tasks/{task['id']}", json={"title": "Изменённая задача"})
    client.delete(f"/api/attachments/{attachment['id']}")
    client.delete(f"/api/project-documents/{document['id']}")
    assert client.get(f"/api/tasks/{task['id']}").get_json()["title"] == "Изменённая задача"

    restored = client.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(backup_bytes), "QuestLog-backup.zip")},
        content_type="multipart/form-data",
    )
    assert restored.status_code == 200, restored.get_json()
    assert client.get(f"/api/tasks/{task['id']}").get_json()["title"] == "Сохранённая задача"
    assert (Path(server.ATTACH_DIR) / attachment_name).read_bytes() == b"saved attachment"
    assert (
        Path(server.DOC_DIR) / str(board_id) / document_name
    ).read_bytes() == b"saved document"
    assert list(Path(server.BACKUP_DIR).glob("questlog-before-restore-*.zip"))


def test_restore_rejects_invalid_archive_without_changing_data(client, board):
    board_id, columns = board
    task = make_task(client, board_id, columns["Бэклог"], "Не трогать")
    response = client.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(b"not a zip"), "backup.zip")},
        content_type="multipart/form-data",
    )
    assert response.status_code == 400
    assert client.get(f"/api/tasks/{task['id']}").get_json()["title"] == "Не трогать"
    assert list(Path(server.BACKUP_DIR).glob("questlog-before-restore-*.zip")) == []


def test_create_backup_leaves_no_work_directory(client, tmp_path):
    destination = tmp_path / "backups" / "snapshot.zip"
    backup.create_backup(server.DB_PATH, server.ATTACH_DIR, server.DOC_DIR, destination)
    assert destination.is_file()
    assert list(destination.parent.glob("questlog-backup-*")) == []


def test_download_backup_leaves_no_export_directory(client):
    response = client.post("/api/backups")
    assert response.status_code == 200
    response.close()
    assert list(Path(server.APP_DIR).glob("questlog-export-*")) == []


def test_restore_leaves_no_staging_directory(client, board):
    export = client.post("/api/backups")
    payload = export.data
    export.close()
    restored = client.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(payload), "QuestLog-backup.zip")},
        content_type="multipart/form-data",
    )
    assert restored.status_code == 200, restored.get_json()
    assert list(Path(server.APP_DIR).glob("questlog-restore-*")) == []


def test_regular_upload_limit_is_preserved(client, monkeypatch):
    monkeypatch.setattr(server, "MAX_UPLOAD_BYTES", 64)
    response = client.post(
        "/api/boards",
        data=b"x" * 65,
        content_type="application/octet-stream",
    )
    assert response.status_code == 413
    assert response.get_json()["error"]


def test_restore_rejects_path_traversal(client, board, tmp_path):
    board_id, columns = board
    task = make_task(client, board_id, columns["Бэклог"], "Не трогать")
    export = client.post("/api/backups")
    with zipfile.ZipFile(io.BytesIO(export.data)) as source:
        entries = [(name, source.read(name)) for name in source.namelist()]
    export.close()
    contents = io.BytesIO()
    with zipfile.ZipFile(contents, "w") as archive:
        for name, data in entries:
            archive.writestr(name, data)
        archive.writestr("../outside.txt", b"unsafe")

    response = client.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(contents.getvalue()), "backup.zip")},
        content_type="multipart/form-data",
    )
    assert response.status_code == 400
    assert not (tmp_path / "outside.txt").exists()
    assert client.get(f"/api/tasks/{task['id']}").get_json()["title"] == "Не трогать"


def test_restore_rejects_archive_missing_files(client, board):
    board_id, columns = board
    task = make_task(client, board_id, columns["Бэклог"], "Не трогать")
    attachment = client.post(
        f"/api/tasks/{task['id']}/attachments",
        data={"file": (io.BytesIO(b"saved attachment"), "saved.txt")},
        content_type="multipart/form-data",
    ).get_json()
    with server.app.app_context():
        attachment_name = server.get_db().execute(
            "SELECT stored_name FROM attachments WHERE id=?", (attachment["id"],)
        ).fetchone()["stored_name"]
    export = client.post("/api/backups")
    with zipfile.ZipFile(io.BytesIO(export.data)) as source:
        entries = [
            (name, source.read(name))
            for name in source.namelist()
            if name != f"attachments/{attachment_name}"
        ]
    export.close()
    contents = io.BytesIO()
    with zipfile.ZipFile(contents, "w") as archive:
        for name, data in entries:
            archive.writestr(name, data)

    response = client.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(contents.getvalue()), "backup.zip")},
        content_type="multipart/form-data",
    )
    assert response.status_code == 400
    assert "не хватает" in response.get_json()["error"]
    assert client.get(f"/api/tasks/{task['id']}").get_json()["title"] == "Не трогать"
    assert (Path(server.ATTACH_DIR) / attachment_name).is_file()


def test_automatic_backup_is_listed_and_restorable(client, board):
    board_id, columns = board
    task = make_task(client, board_id, columns["Бэклог"], "Сохранённая задача")
    created = backup.create_automatic_backup(
        server.DB_PATH,
        server.ATTACH_DIR,
        server.DOC_DIR,
        server.BACKUP_DIR,
    )
    assert created is not None
    client.put(f"/api/tasks/{task['id']}", json={"title": "Изменённая задача"})

    listed = client.get("/api/backups")
    assert listed.status_code == 200
    assert listed.get_json()[0]["name"] == created.name
    restored = client.post("/api/backups/restore", json={"backup_name": created.name})
    assert restored.status_code == 200, restored.get_json()
    assert client.get(f"/api/tasks/{task['id']}").get_json()["title"] == "Сохранённая задача"


def test_automatic_backups_run_once_per_day_and_keep_seven(client, tmp_path):
    backup_dir = tmp_path / "scheduled"
    today = backup.datetime.date(2026, 10, 5)
    for day in range(1, 8):
        date = backup.datetime.date(2026, 9, day)
        path = backup_dir / f"questlog-auto-{date.isoformat()}-120000.zip"
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"old backup")

    created = backup.create_automatic_backup(
        server.DB_PATH, server.ATTACH_DIR, server.DOC_DIR, backup_dir, today=today
    )
    assert created is not None and created.is_file()
    assert len(list(backup_dir.glob("questlog-auto-*.zip"))) == 7
    assert backup.create_automatic_backup(
        server.DB_PATH, server.ATTACH_DIR, server.DOC_DIR, backup_dir, today=today
    ) is None
