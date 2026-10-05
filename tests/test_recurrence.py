"""Тесты повторяющихся задач."""


def create_task(client, board_id, column_id, **fields):
    payload = {
        "board_id": board_id,
        "column_id": column_id,
        "title": "Регулярная задача",
    }
    payload.update(fields)
    return client.post("/api/tasks", json=payload)


def test_recurring_task_creates_next_monthly_occurrence_on_completion(client, board):
    board_id, columns = board
    task_response = create_task(
        client,
        board_id,
        columns["Бэклог"],
        title="Сверить отчёт",
        description="Проверить цифры",
        priority="high",
        tags=["Финансы"],
        due_date="2026-01-31",
        recurrence="monthly",
    )
    assert task_response.status_code == 201
    task = task_response.get_json()
    assert task["recurrence"] == "monthly"

    subtask = client.post(
        f"/api/tasks/{task['id']}/subtasks", json={"title": "Проверить сумму"}
    ).get_json()
    client.put(f"/api/subtasks/{subtask['id']}", json={"done": True})
    completed = client.post(
        f"/api/tasks/{task['id']}/move",
        json={"column_id": columns["Done"], "position": 0},
    )
    assert completed.status_code == 200
    next_task_id = completed.get_json()["recurring_task_id"]
    assert next_task_id

    next_task = client.get(f"/api/tasks/{next_task_id}").get_json()
    assert next_task["title"] == "Сверить отчёт"
    assert next_task["description"] == "Проверить цифры"
    assert next_task["priority"] == "high"
    assert next_task["tags"] == ["Финансы"]
    assert next_task["due_date"] == "2026-02-28"
    assert next_task["recurrence"] == "monthly"
    assert next_task["subtasks"][0]["title"] == "Проверить сумму"
    assert next_task["subtasks"][0]["done"] is False

    second_completion = client.post(
        f"/api/tasks/{next_task_id}/move",
        json={"column_id": columns["Done"], "position": 1},
    )
    next_month = client.get(
        f"/api/tasks/{second_completion.get_json()['recurring_task_id']}"
    ).get_json()
    assert next_month["due_date"] == "2026-03-31"

    client.post(
        f"/api/tasks/{task['id']}/move",
        json={"column_id": columns["Бэклог"], "position": 0},
    )
    repeated_completion = client.post(
        f"/api/tasks/{task['id']}/move",
        json={"column_id": columns["Done"], "position": 2},
    )
    assert not repeated_completion.get_json().get("recurring_task_id")


def test_daily_and_weekly_recurrence_advance_due_dates(client, board):
    board_id, columns = board
    daily = create_task(
        client,
        board_id,
        columns["Бэклог"],
        due_date="2026-04-10",
        recurrence="daily",
    ).get_json()
    weekly = create_task(
        client,
        board_id,
        columns["Бэклог"],
        due_date="2026-04-10",
        recurrence="weekly",
    ).get_json()

    daily_result = client.post(
        f"/api/tasks/{daily['id']}/move",
        json={"column_id": columns["Done"], "position": 0},
    ).get_json()
    weekly_result = client.post(
        f"/api/tasks/{weekly['id']}/move",
        json={"column_id": columns["Done"], "position": 1},
    ).get_json()
    assert client.get(f"/api/tasks/{daily_result['recurring_task_id']}").get_json()["due_date"] == "2026-04-11"
    assert client.get(f"/api/tasks/{weekly_result['recurring_task_id']}").get_json()["due_date"] == "2026-04-17"


def test_bulk_completion_creates_next_occurrences(client, board):
    board_id, columns = board
    created = create_task(
        client,
        board_id,
        columns["Бэклог"],
        tags=["batch"],
        recurrence="daily",
        due_date="2026-05-01",
    ).get_json()
    response = client.post(
        "/api/tasks/bulk-move",
        json={
            "tag": "batch",
            "source_board_id": board_id,
            "target_board_id": board_id,
            "target_column_id": columns["Done"],
        },
    )
    assert response.status_code == 200
    assert response.get_json()["recurring_created"] == 1
    tasks = client.get(f"/api/state?board_id={board_id}").get_json()["columns"]
    backlog = next(column for column in tasks if column["id"] == columns["Бэклог"])
    assert len(backlog["tasks"]) == 1
    assert backlog["tasks"][0]["id"] != created["id"]


def test_create_and_update_reject_unknown_recurrence(client, board):
    board_id, columns = board
    invalid_create = create_task(
        client, board_id, columns["Бэклог"], recurrence="yearly"
    )
    assert invalid_create.status_code == 400

    task = create_task(client, board_id, columns["Бэклог"]).get_json()
    invalid_update = client.put(
        f"/api/tasks/{task['id']}", json={"recurrence": "yearly"}
    )
    assert invalid_update.status_code == 400
    assert client.get(f"/api/tasks/{task['id']}").get_json()["recurrence"] == "none"
