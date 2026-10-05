"""Тесты зависимостей между задачами."""

import sqlite3

def make_task(client, board_id, column_id, title, **fields):
    payload = {
        "board_id": board_id,
        "column_id": column_id,
        "title": title,
    }
    payload.update(fields)
    response = client.post("/api/tasks", json=payload)
    assert response.status_code == 201
    return response.get_json()


def test_add_and_remove_task_dependency(client, board):
    board_id, columns = board
    blocker = make_task(client, board_id, columns["Бэклог"], "Подготовить макет")
    task = make_task(client, board_id, columns["Todo"], "Сверстать страницу")

    response = client.post(
        f"/api/tasks/{task['id']}/dependencies",
        json={"blocker_task_id": blocker["id"]},
    )
    assert response.status_code == 201

    task_details = client.get(f"/api/tasks/{task['id']}").get_json()
    blocker_details = client.get(f"/api/tasks/{blocker['id']}").get_json()
    assert task_details["dependencies"]["blocked_by"] == [{
        "id": blocker["id"],
        "title": "Подготовить макет",
        "column_name": "Бэклог",
    }]
    assert blocker_details["dependencies"]["blocks"] == [{
        "id": task["id"],
        "title": "Сверстать страницу",
        "column_name": "Todo",
    }]

    response = client.delete(
        f"/api/tasks/{task['id']}/dependencies/{blocker['id']}"
    )
    assert response.status_code == 200
    assert client.get(f"/api/tasks/{task['id']}").get_json()["dependencies"] == {
        "blocked_by": [],
        "blocks": [],
    }


def test_dependencies_reject_invalid_links_and_cycles(client, board):
    board_id, columns = board
    first = make_task(client, board_id, columns["Бэклог"], "Первая")
    second = make_task(client, board_id, columns["Бэклог"], "Вторая")
    third = make_task(client, board_id, columns["Бэклог"], "Третья")
    other_board = client.post("/api/boards", json={"name": "Другая"}).get_json()
    other_column = client.get(
        f"/api/state?board_id={other_board['id']}"
    ).get_json()["columns"][0]
    foreign = make_task(client, other_board["id"], other_column["id"], "Чужая")

    self_link = client.post(
        f"/api/tasks/{first['id']}/dependencies",
        json={"blocker_task_id": first["id"]},
    )
    missing_link = client.post(
        f"/api/tasks/{first['id']}/dependencies",
        json={"blocker_task_id": 999999},
    )
    cross_board_link = client.post(
        f"/api/tasks/{first['id']}/dependencies",
        json={"blocker_task_id": foreign["id"]},
    )
    assert self_link.status_code == 400
    assert missing_link.status_code == 404
    assert cross_board_link.status_code == 400

    assert client.post(
        f"/api/tasks/{second['id']}/dependencies",
        json={"blocker_task_id": first["id"]},
    ).status_code == 201
    assert client.post(
        f"/api/tasks/{third['id']}/dependencies",
        json={"blocker_task_id": second["id"]},
    ).status_code == 201
    cycle = client.post(
        f"/api/tasks/{first['id']}/dependencies",
        json={"blocker_task_id": third["id"]},
    )
    duplicate = client.post(
        f"/api/tasks/{second['id']}/dependencies",
        json={"blocker_task_id": first["id"]},
    )
    assert cycle.status_code == 400
    assert duplicate.status_code == 409


def test_moving_a_task_to_another_board_preserves_dependency_integrity(client, board):
    board_id, columns = board
    blocker = make_task(client, board_id, columns["Бэклог"], "Блокирующая")
    task = make_task(client, board_id, columns["Todo"], "Зависимая")
    assert client.post(
        f"/api/tasks/{task['id']}/dependencies",
        json={"blocker_task_id": blocker["id"]},
    ).status_code == 201
    other_board = client.post("/api/boards", json={"name": "Другая"}).get_json()
    other_column = client.get(
        f"/api/state?board_id={other_board['id']}"
    ).get_json()["columns"][0]

    response = client.post(
        f"/api/tasks/{task['id']}/move",
        json={"column_id": other_column["id"], "position": 0},
    )
    assert response.status_code == 400
    assert client.get(f"/api/tasks/{task['id']}").get_json()["board_id"] == board_id
    assert client.get(f"/api/tasks/{task['id']}").get_json()["dependencies"]["blocked_by"]


def test_bulk_move_rejects_splitting_dependency_links(client, board):
    board_id, columns = board
    blocker = make_task(
        client, board_id, columns["Бэклог"], "Блокирующая", tags=["batch"]
    )
    task = make_task(client, board_id, columns["Todo"], "Зависимая")
    assert client.post(
        f"/api/tasks/{task['id']}/dependencies",
        json={"blocker_task_id": blocker["id"]},
    ).status_code == 201
    other_board = client.post("/api/boards", json={"name": "Другая"}).get_json()

    response = client.post(
        "/api/tasks/bulk-move",
        json={
            "tag": "batch",
            "source_board_id": board_id,
            "target_board_id": other_board["id"],
        },
    )
    assert response.status_code == 400
    assert client.get(f"/api/tasks/{blocker['id']}").get_json()["board_id"] == board_id
    assert client.get(f"/api/tasks/{task['id']}").get_json()["board_id"] == board_id


def test_bulk_move_keeps_links_when_both_tasks_move(client, board):
    board_id, columns = board
    blocker = make_task(
        client, board_id, columns["Бэклог"], "Блокирующая", tags=["batch"]
    )
    task = make_task(
        client, board_id, columns["Todo"], "Зависимая", tags=["batch"]
    )
    assert client.post(
        f"/api/tasks/{task['id']}/dependencies",
        json={"blocker_task_id": blocker["id"]},
    ).status_code == 201
    other_board = client.post("/api/boards", json={"name": "Другая"}).get_json()

    response = client.post(
        "/api/tasks/bulk-move",
        json={
            "tag": "batch",
            "source_board_id": board_id,
            "target_board_id": other_board["id"],
        },
    )
    assert response.status_code == 200
    assert response.get_json()["moved"] == 2
    assert client.get(f"/api/tasks/{task['id']}").get_json()["dependencies"]["blocked_by"][0]["id"] == blocker["id"]


def test_migration_creates_dependency_table_for_existing_databases(client):
    from server import DB_PATH, migrate_db

    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("DROP TABLE task_dependencies")
        migrate_db(conn)
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
    assert "task_dependencies" in tables


def test_restore_migrates_a_backup_without_dependency_table(client, tmp_path, board):
    import backup
    from server import DB_PATH, migrate_db

    board_id, columns = board
    task = make_task(client, board_id, columns["Бэклог"], "Старая задача")
    legacy_db = tmp_path / "legacy.db"
    archive_path = tmp_path / "legacy.zip"
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("DROP TABLE task_dependencies")
        conn.execute("DROP TABLE task_template_subtasks")
        conn.execute("DROP TABLE task_templates")
        conn.execute("DROP TABLE recurring_task_links")
        conn.execute("ALTER TABLE tasks DROP COLUMN recurrence_day")
        conn.execute("ALTER TABLE tasks DROP COLUMN recurrence")
        with sqlite3.connect(legacy_db) as snapshot:
            conn.backup(snapshot)
        migrate_db(conn)

    backup.create_backup(
        legacy_db,
        tmp_path / "attachments",
        tmp_path / "documents",
        archive_path,
    )
    with archive_path.open("rb") as archive_file:
        response = client.post(
            "/api/backups/restore",
            data={"file": (archive_file, "legacy.zip")},
            content_type="multipart/form-data",
        )

    assert response.status_code == 200
    details = client.get(f"/api/tasks/{task['id']}").get_json()
    assert details["dependencies"] == {"blocked_by": [], "blocks": []}
    assert details["recurrence"] == "none"
    assert client.get(f"/api/boards/{board_id}/task-templates").get_json() == []
