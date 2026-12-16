#!/usr/bin/env python3
"""
Сборка QuestLog в один файл.

Зачем: сейчас запуск требует Python и pip — это главный барьер для всех,
кроме разработчиков. Один файл запускается двойным кликом и содержит
всё нужное: сервер, интерфейс и зависимости.

Запуск:
    pip install -r requirements.txt pyinstaller
    python build_exe.py

Результат:
    dist/QuestLog[.exe]            — Personal (по умолчанию)
    dist/QuestLog-Corporate[.exe]  — корпоративный сервер (--edition corporate)

Что попадает внутрь:
    static/    — интерфейс и стили (server.py ищет их через resource_path)
    VERSION    — номер версии (без него подпись в подвале и проверка
                 обновлений внутри .exe останутся пустыми)
    server.py, desktop.py, corporate_server.py — точки входа и логика

Что НЕ попадает (и не надо): пользовательские данные лежат в ~/.questlog
и собранный файл к ним отношения не имеет — резервная копия по-прежнему
это папка .questlog.
"""
import os
import shutil
import subprocess
import sys
import argparse

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
from console_out import use_utf8  # noqa: E402  — соседний модуль, путь выше
EDITIONS = {
    "personal": ("QuestLog", "desktop.py", True),
    "corporate": ("QuestLog-Corporate", "corporate_server.py", False),
}


def fail(message):
    print(f"build_exe: {message}")
    sys.exit(1)


def main():
    use_utf8()

    parser = argparse.ArgumentParser(description="Сборка QuestLog для выбранной редакции")
    parser.add_argument(
        "--edition", choices=EDITIONS, default="personal",
        help="personal (по умолчанию) или corporate",
    )
    args = parser.parse_args()
    app_name, entry_name, windowed = EDITIONS[args.edition]
    entry = os.path.join(ROOT, entry_name)

    if not os.path.exists(entry):
        fail(f"не найден {entry}")

    try:
        import PyInstaller  # noqa: F401
    except ImportError:
        fail(
            "не установлен PyInstaller.\n"
            "        Установите его: pip install pyinstaller\n"
            "        (или вместе со всеми зависимостями: "
            "pip install -r requirements.txt pyinstaller)"
        )

    for stale in ("build", f"{app_name}.spec"):
        path = os.path.join(ROOT, stale)
        if os.path.isdir(path):
            shutil.rmtree(path, ignore_errors=True)
        elif os.path.exists(path):
            os.remove(path)

    # Waitress загружается динамически в обеих точках входа.
    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm",
        "--onefile",
        "--name", app_name,
        "--add-data", f"{os.path.join(ROOT, 'static')}{os.pathsep}static",
        # Номер версии читается из файла — без него в подвале сборки
        # будет пусто и обновления не сравнятся с релизом на GitHub.
        "--add-data", f"{os.path.join(ROOT, 'VERSION')}{os.pathsep}.",
        "--hidden-import", "waitress",
        "--collect-submodules", "waitress",
        entry,
    ]
    if windowed:
        # Personal живёт в трее и окне; отдельное окно консоли не нужно.
        cmd.insert(5, "--windowed")
    if os.name == "nt":
        cmd.extend(["--icon", os.path.join(ROOT, "static", "questlog.ico")])
    print("build_exe: " + " ".join(cmd[:6]) + " …")
    result = subprocess.run(cmd, cwd=ROOT)
    if result.returncode != 0:
        fail("PyInstaller завершился с ошибкой (см. вывод выше)")

    binary = app_name + (".exe" if os.name == "nt" else "")
    built = os.path.join(ROOT, "dist", binary)
    if not os.path.exists(built):
        fail(f"сборка прошла, но {built} не найден")

    size_mb = os.path.getsize(built) / 1024 / 1024
    print()
    print(f"build_exe: готово — {built} ({size_mb:.1f} МБ)")
    data_dir = "~/.questlog" if args.edition == "personal" else "~/.questlog-corporate"
    print(f"build_exe: данные по умолчанию в {data_dir}; это отдельная папка.")


if __name__ == "__main__":
    main()