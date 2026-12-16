"""Тесты напоминаний desktop-режима (desktop.py).

Проверяют выборку напоминаний (просроченные/сегодняшние и давно не
обновлявшиеся задачи), обновление снимка для меню трея и API для
встроенной панели в окне приложения. Системные всплывающие уведомления
больше не показываются.
"""

import datetime
import sqlite3
import sys
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import desktop  # noqa: E402  — импорт после правки sys.path
import server  # noqa: E402


def make_task(client, board_id, column_id, title, **fields):
    payload = {"board_id": board_id, "column_id": column_id, "title": title}
    payload.update(fields)
    response = client.post("/api/tasks", json=payload)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


# ============================================================
# Напоминания по сроку и без движения
# ============================================================

def test_collect_reminders_due_and_stale(client, board):
    board_id, columns = board
    today = datetime.date.today()

    due = make_task(
        client, board_id, columns["Todo"], "Сдать отчёт",
        due_date=today.isoformat(),
    )
    stale = make_task(
        client, board_id, columns["Todo"], "Застрявшая задача",
    )
    fresh = make_task(
        client, board_id, columns["Todo"], "Свежая задача",
    )
    done = make_task(
        client, board_id, columns["Done"], "Уже сделано",
        due_date=today.isoformat(),
    )

    old = (
        datetime.datetime.now()
        - datetime.timedelta(days=server.STUCK_STALE_DAYS + 1)
    ).isoformat(timespec="seconds")
    db = sqlite3.connect(server.DB_PATH)
    try:
        db.execute("UPDATE tasks SET updated_at=? WHERE id=?", (old, stale["id"]))
        db.commit()
    finally:
        db.close()

    reminders = desktop._collect_reminders()
    by_id = {item["task_id"]: item for item in reminders}

    assert by_id[due["id"]]["kind"] == "due"
    assert "срок" in by_id[due["id"]]["detail"]
    assert by_id[stale["id"]]["kind"] == "stale"
    assert "без изменений" in by_id[stale["id"]]["detail"]
    assert fresh["id"] not in by_id
    assert done["id"] not in by_id


def test_collect_reminders_skips_future_due_without_movement(client, board):
    board_id, columns = board
    future = (
        datetime.date.today() + datetime.timedelta(days=3)
    ).isoformat()
    task = make_task(
        client, board_id, columns["Todo"], "Будущая задача",
        due_date=future,
    )

    reminders = desktop._collect_reminders()
    assert task["id"] not in {item["task_id"] for item in reminders}


def test_refresh_reminders_updates_snapshot_without_system_toast(monkeypatch):
    reminders = [
        {
            "task_id": 1,
            "board_id": 2,
            "title": "Сдать отчёт",
            "board_name": "Рабочая доска",
            "kind": "due",
            "detail": "срок сегодня",
        },
    ]
    notifications = []
    monkeypatch.setattr(desktop, "_collect_reminders", lambda: reminders)
    monkeypatch.setattr(desktop, "_reminders", [])
    monkeypatch.setattr(
        desktop,
        "_icon",
        SimpleNamespace(
            HAS_NOTIFICATION=True,
            update_menu=lambda: None,
            notify=lambda message, title: notifications.append((title, message)),
        ),
    )

    desktop.refresh_reminders()

    assert desktop._reminders_snapshot() == reminders
    assert notifications == []


def test_api_reminders_returns_items_for_in_app_panel(client, board):
    board_id, columns = board
    today = datetime.date.today()
    task = make_task(
        client, board_id, columns["Todo"], "Сдать отчёт",
        due_date=today.isoformat(),
    )

    response = client.get("/api/reminders")

    assert response.status_code == 200
    reminders = response.get_json()["reminders"]
    found = [item for item in reminders if item["task_id"] == task["id"]]
    assert len(found) == 1
    assert found[0]["board_id"] == board_id
    assert found[0]["kind"] == "due"
    assert "срок" in found[0]["detail"]
