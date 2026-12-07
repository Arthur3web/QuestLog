#!/usr/bin/env python3
"""
QuestLog — desktop-режим.

Оборачивает локальный Flask-сервер (server.py) в нативное приложение:
  - иконка в системном трее (pystray);
  - окно приложения (pywebview) вместо вкладки браузера;
  - закрытие окна сворачивает приложение в трей, выход — из меню трея;
  - автозапуск при входе в систему включается прямо из меню трея;
  - повторный запуск не создаёт вторую копию, а поднимает существующее окно.

Запуск:
    python desktop.py            # окно открывается сразу
    python desktop.py --hidden   # стартовать свернутым в трей

Данные по-прежнему в ~/.questlog/.
"""
import argparse
import datetime
import os
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
HOST = "127.0.0.1"
BASE_PORT = 8420
MAX_PORT_TRIES = 30

# The desktop application is always the single-user Personal edition.
os.environ["QUESTLOG_EDITION"] = "personal"
os.environ["QUESTLOG_DATA_DIR"] = os.path.join(
    os.path.expanduser("~"), ".questlog"
)

sys.path.insert(0, BASE_DIR)

import server  # noqa: E402  (импортирует Flask-приложение без запуска; заодно создаёт/мигрирует APP_DIR)
from flask import jsonify  # noqa: E402

APP_DIR = server.APP_DIR
PORT_FILE = os.path.join(APP_DIR, "desktop_port.txt")

window = None          # pywebview.Window
_icon = None           # pystray.Icon
_quitting = False
_tray_ok = False

# Напоминания в трее: срок и давно не обновлявшиеся задачи.
# Сводное уведомление показывается не чаще одного раза в день.
REMINDER_POLL_SECONDS = 60
REMINDER_LIMIT = 4
REMINDER_DAILY_HOUR = 9
REMINDER_NOTIFICATION_CLICK = 1029  # NIN_BALLOONUSERCLICK в Windows
_reminders = []           # снимок для меню трея (dict-записи)
_reminders_lock = threading.Lock()
_pending_reminder = None   # задача, к карточке которой ведёт клик по балуну
_last_notified_day = ""


# ============================================================
# Extra route: second launch raises the existing window
# ============================================================
def show_window():
    w = globals().get("window")
    if w is None:
        return False
    try:
        w.show()
        try:
            w.evaluate_js("window.focus()")
        except Exception:
            pass
        return True
    except Exception:
        return False


@server.app.route("/focus", methods=["POST"])
def _focus_route():
    return jsonify({"ok": show_window()})


# ============================================================
# Port management (base 8420, then +1…+30; reuse live instance)
# ============================================================
def port_busy(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex((HOST, port)) == 0


def health_ok(port):
    try:
        with urllib.request.urlopen(f"http://{HOST}:{port}/api/health", timeout=1.5) as r:
            return r.status == 200
    except Exception:
        return False


def read_saved_port():
    try:
        with open(PORT_FILE, "r", encoding="utf-8") as f:
            return int(f.read().strip())
    except Exception:
        return None


def save_port(port):
    try:
        with open(PORT_FILE, "w", encoding="utf-8") as f:
            f.write(str(port))
    except Exception:
        pass


# ============================================================
# Reminders: due and stale tasks, quiet hours, click to card
# ============================================================
def _clock(value, fallback):
    try:
        hour, minute = str(value).strip().split(":", 1)
        return datetime.time(int(hour), int(minute))
    except Exception:
        return fallback


def quiet_hours():
    """Тихие часы из окружения; по умолчанию 22:00–08:00."""
    start = _clock(os.environ.get("QUESTLOG_QUIET_START", "22:00"),
                   datetime.time(22, 0))
    end = _clock(os.environ.get("QUESTLOG_QUIET_END", "08:00"),
                 datetime.time(8, 0))
    return start, end


def in_quiet_hours(now=None):
    """Тихие часы могут пересекать полночь (22:00–08:00)."""
    now = now or datetime.datetime.now()
    start, end = quiet_hours()
    if start == end:
        return False
    current = now.time()
    if start < end:
        return start <= current < end
    return current >= start or current < end


def _short_due(value):
    try:
        return datetime.date.fromisoformat(str(value)[:10]).strftime("%d.%m")
    except Exception:
        return str(value or "")


def _collect_reminders():
    """Просроченные/сегодняшние и давно не менявшиеся незавершённые задачи.

    Читаем SQLite напрямую: фоновый поток трея не имеет Flask-контекста
    запроса и cookie-сессии, но база у приложения одна и та же.
    """
    today = datetime.date.today().isoformat()
    stale_before = (
        datetime.datetime.now() - datetime.timedelta(days=server.STUCK_STALE_DAYS)
    ).isoformat(timespec="seconds")
    query = """
        SELECT t.id, t.title, t.board_id, t.due_date, t.updated_at,
               COALESCE(b.name, '') AS board_name
        FROM tasks t
        JOIN columns c ON c.id = t.column_id
        JOIN boards b ON b.id = t.board_id
        WHERE c.is_done_state = 0
        ORDER BY CASE WHEN t.due_date = '' THEN 1 ELSE 0 END,
                 t.due_date, t.updated_at
    """
    try:
        db = sqlite3.connect(server.DB_PATH)
        db.row_factory = sqlite3.Row
        try:
            rows = db.execute(query).fetchall()
        finally:
            db.close()
    except Exception as e:  # pragma: no cover — база может быть занята
        print(f"[QuestLog] Напоминания: не удалось прочитать базу: {e}",
              file=sys.stderr)
        return []

    due, stale = [], []
    for row in rows:
        due_date = row["due_date"] or ""
        updated_at = row["updated_at"] or ""
        if due_date and due_date <= today:
            if len(due) < REMINDER_LIMIT:
                detail = (
                    "срок сегодня" if due_date == today
                    else f"срок просрочен с {_short_due(due_date)}"
                )
                due.append({
                    "task_id": row["id"],
                    "board_id": row["board_id"],
                    "title": row["title"],
                    "board_name": row["board_name"],
                    "kind": "due",
                    "detail": detail,
                })
        elif updated_at and updated_at < stale_before:
            if len(stale) < REMINDER_LIMIT:
                stale.append({
                    "task_id": row["id"],
                    "board_id": row["board_id"],
                    "title": row["title"],
                    "board_name": row["board_name"],
                    "kind": "stale",
                    "detail": f"без изменений {server.STUCK_STALE_DAYS} дн.",
                })
    return due + stale


def _reminders_snapshot():
    with _reminders_lock:
        return list(_reminders)


def _clip(text, limit):
    text = str(text or "")
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _show_reminder_notification(reminder, reminder_count=1):
    global _pending_reminder
    if not _icon or not getattr(_icon, "HAS_NOTIFICATION", False):
        return
    with _reminders_lock:
        _pending_reminder = reminder
    if reminder_count % 10 == 1 and reminder_count % 100 != 11:
        task_word = "задача"
        verb = "требует"
    elif 2 <= reminder_count % 10 <= 4 and not 12 <= reminder_count % 100 <= 14:
        task_word = "задачи"
        verb = "требуют"
    else:
        task_word = "задач"
        verb = "требуют"
    title = _clip(f"{reminder_count} {task_word} {verb} внимания", 60)
    message = _clip(
        f"«{reminder['title']}» · доска «{reminder['board_name']}» · "
        f"{reminder['detail']}. "
        "Нажмите, чтобы открыть карточку.",
        220,
    )
    try:
        _icon.notify(message, title)
    except Exception as e:  # pragma: no cover — оболочка без уведомлений
        print(f"[QuestLog] Напоминание не показано: {e}", file=sys.stderr)


def open_task_card(reminder):
    """Показать окно и открыть карточку задачи через мост в JS.

    Окно может быть скрыто в трее, а страница — ещё грузиться сразу
    после старта, поэтому переключение доски и карточки повторяем с паузой.
    """
    if not reminder or not show_window():
        return
    script = (
        "window.TaskBoard && window.TaskBoard.openTask("
        f"{int(reminder['task_id'])}, {int(reminder['board_id'])})"
    )
    for attempt in range(3):
        if attempt:
            time.sleep(1.0)
        try:
            if window.evaluate_js(
                "Boolean(window.TaskBoard && window.TaskBoard.openTask)"
            ):
                window.evaluate_js(script)
                return
        except Exception:
            continue


def _open_pending_reminder():
    with _reminders_lock:
        reminder = _pending_reminder
    open_task_card(reminder)


def refresh_reminders(now=None):
    """Обновить меню трея и, вне тихих часов, показать дневную сводку."""
    global _last_notified_day
    found = _collect_reminders()
    with _reminders_lock:
        _reminders[:] = found
    if _icon:
        try:
            _icon.update_menu()
        except Exception:
            pass
    if not _icon or not getattr(_icon, "HAS_NOTIFICATION", False):
        return

    now = now or datetime.datetime.now()
    if in_quiet_hours(now) or now.hour < REMINDER_DAILY_HOUR:
        return

    day = now.date().isoformat()
    if day == _last_notified_day or not found:
        return

    _show_reminder_notification(found[0], len(found))
    _last_notified_day = day


def _reminder_loop():
    # Даём окну загрузить main.js, затем проверяем раз в минуту.
    time.sleep(5)
    while not _quitting:
        try:
            refresh_reminders()
        except Exception as e:  # pragma: no cover — поток не должен падать
            print(f"[QuestLog] Напоминания: {e}", file=sys.stderr)
        for _ in range(REMINDER_POLL_SECONDS):
            if _quitting:
                return
            time.sleep(1)


# ============================================================
# Tray icon
# ============================================================
def acquire_port():
    """Return (port, reused_existing_instance)."""
    saved = read_saved_port()
    order = ([saved] if saved is not None else []) + [
        BASE_PORT + i for i in range(MAX_PORT_TRIES)
    ]
    seen, candidates = set(), []
    for p in order:
        if p not in seen:
            seen.add(p)
            candidates.append(p)

    for p in candidates:
        if not port_busy(p):
            return p, False
        if health_ok(p):
            return p, True
    raise RuntimeError(
        f"Не найден свободный порт в диапазоне {BASE_PORT}–{BASE_PORT + MAX_PORT_TRIES - 1}"
    )


def start_server(port):
    def run():
        try:
            import logging
            logging.getLogger("werkzeug").setLevel(logging.ERROR)
            try:
                import waitress
                waitress.serve(server.app, host=HOST, port=port, threads=8)
            except ImportError:
                from werkzeug.serving import make_server
                make_server(HOST, port, server.app, threaded=True).serve_forever()
        except Exception as e:  # pragma: no cover
            print(f"[QuestLog] Ошибка сервера: {e}", file=sys.stderr)

    t = threading.Thread(target=run, name="taskboard-server", daemon=True)
    t.start()


# ============================================================
# Tray icon
# ============================================================
def make_icon_image():
    from PIL import Image, ImageDraw

    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.polygon([(32, 3), (61, 32), (32, 61), (3, 32)], fill=(91, 91, 214, 255))
    d.polygon([(32, 13), (51, 32), (32, 51), (13, 32)], fill=(18, 19, 24, 255))
    d.polygon([(32, 24), (40, 32), (32, 40), (24, 32)], fill=(201, 169, 106, 255))
    return img


def on_show(*_):
    show_window()


def on_new_task(*_):
    if show_window():
        try:
            window.evaluate_js(
                "window.TaskBoard && window.TaskBoard.openQuickAdd"
                " && window.TaskBoard.openQuickAdd()"
            )
        except Exception:
            pass


def _reminder_menu_text(index):
    items = _reminders_snapshot()
    if index >= len(items):
        return ""
    item = items[index]
    prefix = "Срок" if item["kind"] == "due" else "Без изменений"
    return _clip(f"{prefix}: {item['title']} ({item['board_name']})", 90)


def _reminder_menu_enabled(index):
    return index < len(_reminders_snapshot())


def _reminder_menu_click(index):
    items = _reminders_snapshot()
    if index < len(items):
        open_task_card(items[index])


def _tray_icon_class():
    """На Windows ловим клик по балуну и открываем карточку задачи.

    Штатный pystray не отдаёт NIN_BALLOONUSERCLICK в WM_NOTIFY, поэтому
    подменяем только обработчик уведомлений, остальное — базовое поведение.
    На других ОС класс остаётся обычным.
    """
    import pystray

    if os.name != "nt":
        return pystray.Icon

    class ReminderIcon(pystray.Icon):
        def _on_notify(self, wparam, lparam):
            if (lparam & 0xFFFF) == REMINDER_NOTIFICATION_CLICK:
                threading.Thread(target=_open_pending_reminder, daemon=True).start()
                return
            return super()._on_notify(wparam, lparam)

    return ReminderIcon


def on_open_data_folder(*_):
    try:
        if os.name == "nt":
            os.startfile(APP_DIR)  # noqa: S606
        elif sys.platform == "darwin":
            subprocess.call(["open", APP_DIR])
        else:
            subprocess.call(["xdg-open", APP_DIR])
    except Exception:
        pass


def on_quit(*_):
    global _quitting
    _quitting = True
    try:
        if window:
            window.destroy()
    except Exception:
        pass
    if _icon:
        try:
            _icon.stop()
        except Exception:
            pass


def setup_tray():
    global _tray_ok, _icon
    try:
        import pystray

        def reminder_text(index):
            def text(_item):
                return _reminder_menu_text(index)
            return text

        def reminder_action(index):
            def action(_icon, _item):
                _reminder_menu_click(index)
            return action

        def reminder_visible(index):
            def visible(_item):
                return _reminder_menu_enabled(index)
            return visible

        reminder_slots = [
            pystray.MenuItem(
                reminder_text(i), reminder_action(i), visible=reminder_visible(i)
            )
            for i in range(REMINDER_LIMIT * 2)
        ]
        reminders_menu = pystray.Menu(
            *reminder_slots,
            pystray.MenuItem(
                "Пока нет напоминаний",
                lambda *_: None,
                visible=lambda *_: not _reminders_snapshot(),
            ),
        )
        menu = pystray.Menu(
            pystray.MenuItem("Открыть QuestLog Personal", on_show, default=True),
            pystray.MenuItem("Напоминания", reminders_menu),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Новая задача", on_new_task),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(
                "Запускать при входе в систему",
                on_toggle_autostart,
                checked=lambda *_: autostart_enabled(),
            ),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Папка с данными", on_open_data_folder),
            pystray.MenuItem("Выход", on_quit),
        )
        icon = _tray_icon_class()("QuestLog Personal", make_icon_image(), "QuestLog Personal", menu)
        _icon = icon
        t = threading.Thread(target=icon.run, name="taskboard-tray", daemon=True)
        t.start()
        t.join(2.0)
        if t.is_alive():
            _tray_ok = True
            threading.Thread(
                target=_reminder_loop, name="taskboard-reminders", daemon=True
            ).start()
        else:
            print("[QuestLog] Трей недоступен — приложение работает без иконки.",
                  file=sys.stderr)
    except Exception as e:
        print(f"[QuestLog] Трей недоступен ({e}) — приложение работает без иконки.",
              file=sys.stderr)


# ============================================================
# Autostart (per-OS)
# ============================================================
def autostart_dir():
    if os.name == "nt":
        return os.path.join(
            os.environ.get("APPDATA", os.path.expanduser("~")),
            "Microsoft", "Windows", "Start Menu", "Programs", "Startup",
        )
    return os.path.join(os.path.expanduser("~"), ".config", "autostart")


def _launcher_command(hidden):
    # В собранном .exe запускать надо сам бинарь, а не интерпретатор
    # с исходником: исходника рядом с exe нет.
    if getattr(sys, "frozen", False):
        args = [sys.executable] + (["--hidden"] if hidden else [])
    else:
        py = sys.executable
        if os.name == "nt":
            pyw = os.path.join(os.path.dirname(py), "pythonw.exe")
            if os.path.exists(pyw):
                py = pyw
        script = os.path.join(BASE_DIR, "desktop.py")
        args = [py, script] + (["--hidden"] if hidden else [])
    if os.name == "nt":
        import subprocess as _sp
        return _sp.list2cmdline(args)
    return " ".join(f'"{a}"' for a in args)


def autostart_enabled():
    names = ("TaskBoard.lnk", "TaskBoard.bat") if os.name == "nt" else ("taskboard.desktop",)
    return any(os.path.exists(os.path.join(autostart_dir(), n)) for n in names)


def set_autostart(enable):
    d = autostart_dir()
    os.makedirs(d, exist_ok=True)

    if not enable:
        for n in ("TaskBoard.lnk", "TaskBoard.bat", "taskboard.desktop", "TaskBoard.bat.bak"):
            p = os.path.join(d, n)
            if os.path.exists(p):
                try:
                    os.remove(p)
                except OSError:
                    pass
        return

    if os.name == "nt":
        try:
            from win32com.client import Dispatch  # pywin32, если установлен
            shell = Dispatch("WScript.Shell")
            lnk = shell.CreateShortCut(os.path.join(d, "TaskBoard.lnk"))
            if getattr(sys, "frozen", False):
                # Собранный .exe запускается сам, без python.exe и исходника.
                lnk.Target = sys.executable
                lnk.Arguments = "--hidden"
            else:
                py = sys.executable
                pyw = os.path.join(os.path.dirname(py), "pythonw.exe")
                if os.path.exists(pyw):
                    py = pyw
                lnk.Target = py
                lnk.Arguments = f'"{os.path.join(BASE_DIR, "desktop.py")}" --hidden'
            lnk.WorkingDirectory = BASE_DIR
            lnk.save()
            return
        except Exception:
            pass
        # Fallback без pywin32: .bat в папке автозагрузки.
        # Путь к проекту может содержать кириллицу, поэтому пишем UTF-8 и
        # переключаем консоль в UTF-8 (chcp 65001): иначе cmd на RU-системах
        # не исполняет путь (молча создавался пустой файл).
        bat = os.path.join(d, "TaskBoard.bat")
        bak = bat + ".bak"
        if os.path.exists(bat):
            try:
                os.replace(bat, bak)
            except OSError:
                pass
        with open(bat, "w", encoding="utf-8") as f:
            f.write('@echo off\r\nchcp 65001 >nul\r\nstart "" ' + _launcher_command(True) + "\r\n")
    else:
        content = (
            "[Desktop Entry]\n"
            "Type=Application\n"
            "Name=QuestLog\n"
            "Exec=" + _launcher_command(True) + "\n"
            "Terminal=false\n"
            "X-GNOME-Autostart-enabled=true\n"
            "Categories=Office;ProjectManagement;\n"
        )
        p = os.path.join(d, "taskboard.desktop")
        with open(p, "w", encoding="utf-8") as f:
            f.write(content)
        try:
            os.chmod(p, 0o755)
        except OSError:
            pass


def on_toggle_autostart(*_):
    try:
        set_autostart(not autostart_enabled())
    except Exception as e:
        print(f"[QuestLog] Не удалось изменить автозапуск: {e}", file=sys.stderr)


# ============================================================
# Window & lifecycle
# ============================================================
def on_window_closing(*_):
    """Крестик окна должен только сворачивать в трей — полный выход
    только через пункт «Выход» в меню трея (on_quit), который сначала
    выставляет _quitting и сам вызывает window.destroy()."""
    if _quitting:
        return True  # даём окну закрыться по-настоящему при выходе из трея
    if _tray_ok:
        try:
            window.hide()
        except Exception:
            pass
        return False  # отменяем реальное закрытие окна
    return True  # трея нет — без него скрытое окно было бы недостижимо


def stop_all():
    global _quitting
    _quitting = True
    try:
        if window:
            window.destroy()
    except Exception:
        pass
    if _icon:
        try:
            _icon.stop()
        except Exception:
            pass


def run_ui(port, start_hidden):
    global window
    import webview

    # Скачивание файлов в окне приложения по умолчанию выключено: WebView2
    # молча игнорирует сохранение, и «Отдать досье», документы и вложения
    # выглядят нерабочими кнопками. Настройку надо выставить до start().
    if hasattr(webview, "settings"):
        webview.settings["ALLOW_DOWNLOADS"] = True

    url = f"http://{HOST}:{port}/"
    window = webview.create_window(
        "QuestLog Personal",
        url,
        width=1280,
        height=800,
        min_size=(940, 600),
        background_color="#221912",
        hidden=start_hidden,
    )
    window.events.closing += on_window_closing
    setup_tray()

    if start_hidden and not _tray_ok:
        # Без трея скрытое окно стало бы недостижимым — показываем.
        try:
            window.show()
        except Exception:
            pass

    try:
        webview.start(private_mode=False)  # сохраняет localStorage между запусками
    finally:
        if _icon:
            try:
                _icon.stop()
            except Exception:
                pass


def show_startup_error(message):
    """Показать отказ старта, даже если приложение запущено свёрнутым."""
    if os.name == "nt":
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(
                None, str(message), "QuestLog не запущен", 0x10
            )
            return
        except Exception:
            pass
    print(f"[QuestLog] {message}", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description="QuestLog desktop (tray) launcher")
    ap.add_argument("--hidden", action="store_true", help="start minimized to tray")
    args = ap.parse_args()

    try:
        server.init_db()
    except server.DatabaseStartupError as exc:
        show_startup_error(str(exc))
        return
    port, reused = acquire_port()

    if reused:
        # Уже работает другой экземпляр — просто поднимаем его окно.
        try:
            req = urllib.request.Request(
                f"http://{HOST}:{port}/focus",
                data=b"{}",
                headers={"Content-Type": "application/json"},
            )
            urllib.request.urlopen(req, timeout=2)
        except Exception:
            pass
        print("[QuestLog] уже запущен — окно поднято.")
        return

    server.start_backup_scheduler(
        server.DB_PATH, server.ATTACH_DIR, server.DOC_DIR, server.BACKUP_DIR
    )
    save_port(port)
    start_server(port)
    for _ in range(50):  # ждём готовности сервера до 5 секунд
        if health_ok(port):
            break
        time.sleep(0.1)

    run_ui(port, args.hidden)


if __name__ == "__main__":
    main()
