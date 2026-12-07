"""Тесты напоминаний desktop-режима (desktop.py).

Проверяют тихие часы (в том числе переход через полночь) и выборку
напоминаний: просроченные/сегодняшние задачи и давно не обновлявшиеся задачи.
GUI-часть (балуны, меню, клик) юнит-тестами не покрывается.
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
# Тихие часы
# ============================================================

def test_quiet_hours_default_cross_midnight(monkeypatch):
    monkeypatch.delenv("QUESTLOG_QUIET_START", raising=False)
    monkeypatch.delenv("QUESTLOG_QUIET_END", raising=False)

    at_night = datetime.datetime(2026, 12, 4, 23, 30)
    at_morning = datetime.datetime(2026, 12, 5, 7, 59)
    at_end = datetime.datetime(2026, 12, 5, 8, 0)
    at_day = datetime.datetime(2026, 12, 4, 12, 0)

    assert desktop.in_quiet_hours(at_night)
    assert desktop.in_quiet_hours(at_morning)
    assert not desktop.in_quiet_hours(at_end)
    assert not desktop.in_quiet_hours(at_day)


def test_quiet_hours_same_day(monkeypatch):
    monkeypatch.setenv("QUESTLOG_QUIET_START", "13:00")
    monkeypatch.setenv("QUESTLOG_QUIET_END", "15:00")

    assert desktop.in_quiet_hours(datetime.datetime(2026, 12, 4, 13, 0))
    assert desktop.in_quiet_hours(datetime.datetime(2026, 12, 4, 14, 59))
    assert not desktop.in_quiet_hours(datetime.datetime(2026, 12, 4, 15, 0))
    assert not desktop.in_quiet_hours(datetime.datetime(2026, 12, 4, 12, 59))


def test_quiet_hours_equal_disables_mute(monkeypatch):
    monkeypatch.setenv("QUESTLOG_QUIET_START", "09:00")
    monkeypatch.setenv("QUESTLOG_QUIET_END", "09:00")

    assert not desktop.in_quiet_hours(datetime.datetime(2026, 12, 4, 9, 0))


def test_quiet_hours_bad_value_falls_back(monkeypatch):
    monkeypatch.setenv("QUESTLOG_QUIET_START", "не время")
    monkeypatch.setenv("QUESTLOG_QUIET_END", "08:00")

    start, end = desktop.quiet_hours()
    assert start == datetime.time(22, 0)
    assert end == datetime.time(8, 0)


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


def test_refresh_reminders_sends_one_daily_summary(monkeypatch):
    reminders = [
        {
            "task_id": 1,
            "board_id": 2,
            "title": "Сдать отчёт",
            "board_name": "Рабочая доска",
            "kind": "due",
            "detail": "срок сегодня",
        },
        {
            "task_id": 3,
            "board_id": 2,
            "title": "Проверить сборку",
            "board_name": "Рабочая доска",
            "kind": "stale",
            "detail": "без изменений 14 дн.",
        },
    ]
    notifications = []
    monkeypatch.setattr(desktop, "_collect_reminders", lambda: reminders)
    monkeypatch.setattr(desktop, "_reminders", [])
    monkeypatch.setattr(desktop, "_pending_reminder", None)
    monkeypatch.setattr(desktop, "_last_notified_day", "")
    monkeypatch.setattr(
        desktop,
        "_icon",
        SimpleNamespace(
            HAS_NOTIFICATION=True,
            update_menu=lambda: None,
            notify=lambda message, title: notifications.append((title, message)),
        ),
    )
    now = datetime.datetime(2026, 12, 6, 10, 0)

    desktop.refresh_reminders(now)
    desktop.refresh_reminders(now)

    assert len(notifications) == 1
    title, message = notifications[0]
    assert title == "2 задачи требуют внимания"
    assert "Сдать отчёт" in message
    assert "Рабочая доска" in message
    assert "срок сегодня" in message
