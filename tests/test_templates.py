"""Тесты шаблонов задач."""


def create_task(client, board_id, column_id, **fields):
    payload = {
        "board_id": board_id,
        "column_id": column_id,
        "title": "Шаблонная задача",
    }
    payload.update(fields)
    return client.post("/api/tasks", json=payload)


def test_save_and_reuse_task_template(client, board):
    board_id, columns = board
    task = create_task(
        client,
        board_id,
        columns["Бэклог"],
        title="Ежемесячный отчёт",
        description="Проверить и отправить отчёт",
        priority="high",
        tags=["Финансы", "Отчёт"],
        recurrence="monthly",
        due_date="2026-01-31",
        subtasks=["Проверить суммы", "Отправить руководителю"],
    ).get_json()

    saved = client.post(f"/api/tasks/{task['id']}/template", json={})
    assert saved.status_code == 201
    template_id = saved.get_json()["id"]
    templates = client.get(
        f"/api/boards/{board_id}/task-templates"
    ).get_json()
    assert len(templates) == 1
    template = templates[0]
    assert template["name"] == "Ежемесячный отчёт"
    assert template["description"] == "Проверить и отправить отчёт"
    assert template["priority"] == "high"
    assert template["tags"] == ["Финансы", "Отчёт"]
    assert template["recurrence"] == "monthly"
    assert template["subtasks"] == [
        "Проверить суммы",
        "Отправить руководителю",
    ]

    created = create_task(
        client,
        board_id,
        columns["Todo"],
        title=template["title"],
        description=template["description"],
        priority=template["priority"],
        tags=template["tags"],
        recurrence=template["recurrence"],
        subtasks=template["subtasks"],
    )
    assert created.status_code == 201
    new_task = client.get(f"/api/tasks/{created.get_json()['id']}").get_json()
    assert new_task["due_date"] == ""
    assert new_task["subtasks_total"] == 2

    client.put(
        f"/api/tasks/{task['id']}",
        json={"description": "Обновлённое описание"},
    )
    client.post(f"/api/tasks/{task['id']}/template", json={})
    updated_templates = client.get(
        f"/api/boards/{board_id}/task-templates"
    ).get_json()
    assert len(updated_templates) == 1
    assert updated_templates[0]["description"] == "Обновлённое описание"

    deleted = client.delete(f"/api/task-templates/{template_id}")
    assert deleted.status_code == 200
    assert client.get(f"/api/boards/{board_id}/task-templates").get_json() == []


def test_task_creation_validates_template_subtasks(client, board):
    board_id, columns = board
    invalid = create_task(
        client,
        board_id,
        columns["Бэклог"],
        subtasks=["Допустимо", 42],
    )
    assert invalid.status_code == 400
    assert client.get(f"/api/state?board_id={board_id}").get_json()["columns"][0]["tasks"] == []
