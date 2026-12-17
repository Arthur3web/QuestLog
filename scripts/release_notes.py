#!/usr/bin/env python3
"""
Текст релиза для GitHub Releases.

Зачем отдельный скрипт: в заметках к релизу нужны вещи, которые руками
легко забыть — номер версии из одного источника, прямые ссылки на оба
файла, контрольные суммы собранных .exe и предупреждение про неподписанные
файлы. Собирать это вручную каждый раз — верный способ выпустить релиз без
хеша.

Запуск:
    python scripts/release_notes.py                       # в stdout
    python scripts/release_notes.py --out notes.md        # в файл
    python scripts/release_notes.py --version 1.0.1       # другой номер
    python scripts/release_notes.py --exe dist/QuestLog.exe
    python scripts/release_notes.py --exe-corporate dist/QuestLog-Corporate.exe

Текст можно править руками: если файл .github/notes/<версия>.md есть, он
подставляется в раздел «Что нового», иначе берётся список последних
коммитов. Скрипт ничего не публикует — это только текст.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from console_out import use_utf8  # noqa: E402  — соседний модуль

# Тот же репозиторий, что и в UPDATE_REPO сервера: ссылка в тексте релиза
# должна вести туда же, куда приложение ходит за обновлениями.
DEFAULT_REPO = "Arthur3web/QuestLog"
EXE_NAME = "QuestLog.exe"
CORPORATE_EXE_NAME = "QuestLog-Corporate.exe"


def fail(message):
    print(f"release_notes: {message}", file=sys.stderr)
    sys.exit(1)


def read_version():
    path = ROOT / "VERSION"
    if not path.exists():
        fail("нет файла VERSION")
    return path.read_text(encoding="utf-8").strip()


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def highlights(version, count):
    """Раздел «Что нового»: файл заготовки, иначе — последние коммиты."""
    draft = ROOT / ".github" / "notes" / f"{version}.md"
    if draft.exists():
        return draft.read_text(encoding="utf-8").strip()
    try:
        out = subprocess.run(
            ["git", "log", f"-{count}", "--pretty=format:%s"],
            cwd=ROOT, capture_output=True, text=True, encoding="utf-8",
            errors="replace", check=True,
        ).stdout.splitlines()
    except Exception:
        return ""
    subjects = [
        subject for subject in out
        if subject.strip() and not subject.startswith("Release v")
        and not subject.startswith("Обновить версию до ")
    ]
    if not subjects:
        return ""
    bullets = "\n".join(f"- {subject}" for subject in subjects)
    return f"### Что нового\n\n{bullets}"


def build_text(version, exe, repo, count, corporate_exe=None):
    tag = f"v{version}"
    files = [
        (
            "Персональная версия",
            EXE_NAME,
            "один пользователь, окно приложения и трей; данные в `~/.questlog`.",
            exe,
        ),
        (
            "Корпоративная версия",
            CORPORATE_EXE_NAME,
            "отдельный локальный сервер с учётными записями и ролями; "
            "данные в `~/.questlog-corporate`.",
            corporate_exe or str(ROOT / "dist" / CORPORATE_EXE_NAME),
        ),
    ]
    lines = [
        f"## QuestLog {version}",
        "",
        "Настольная доска задач, которая работает на вашем компьютере: без "
        "облака. Данные лежат в папке `~/.questlog`, поэтому переносить "
        "программу можно свободно.",
        "",
        "### Скачать (Windows)",
        "",
    ]
    for title, name, note, _ in files:
        url = f"https://github.com/{repo}/releases/download/{tag}/{name}"
        lines += [f"**{title} — [{name}]({url})** — {note}", ""]
    lines += [
        "Оба файла переносимые: распаковывать не нужно, достаточно двойного "
        "клика. Старый файл можно удалить, новый положить в любую папку — "
        "данные от этого не пострадают.",
        "",
        "### Контрольные суммы",
        "",
    ]
    for _, name, _, path in files:
        lines += [f"**{name}**", ""]
        file_path = Path(path) if path else None
        if file_path and file_path.exists():
            size_mb = file_path.stat().st_size / 1024 / 1024
            lines += [
                f"Размер: {size_mb:.1f} МБ",
                "",
                "```",
                f"SHA-256: {sha256(file_path)}",
                "```",
            ]
        else:
            lines.append("_(хеш добавляется при сборке)_")
        lines.append("")
    lines += [
        "### Про неподписанные файлы",
        "",
        "Windows при первом запуске может показать «Windows защитила ваш "
        "компьютер». Это реакция на файл без цифровой подписи, а не на "
        "ошибку сборки: «Подробнее» → «Выполнить в любом случае». Убедиться, "
        "что файл не подменён, можно по хешам выше — сверьте их командой "
        "`Get-FileHash`.",
        "",
    ]
    extra = highlights(version, count)
    if extra:
        lines += [extra, ""]
    lines += [
        "---",
        "",
        "Номер версии — из файла `VERSION` в репозитории. Приложение само "
        "проверяет, не вышел ли новый релиз, и показывает в подвале тихую "
        "ссылку; скачивание и замена файла остаются на вас.",
        "",
    ]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description="Текст релиза QuestLog")
    ap.add_argument("--version", default="", help="номер версии (по умолчанию из VERSION)")
    ap.add_argument("--exe", default=str(ROOT / "dist" / EXE_NAME),
                    help="собранный персональный файл: из него берутся размер и хеш")
    ap.add_argument("--exe-corporate", default=str(ROOT / "dist" / CORPORATE_EXE_NAME),
                    help="собранный корпоративный файл: из него берутся размер и хеш")
    ap.add_argument("--repo", default=os.environ.get("QUESTLOG_UPDATE_REPO") or DEFAULT_REPO)
    ap.add_argument("--commits", type=int, default=20,
                    help="сколько коммитов показывать, если нет заготовки")
    ap.add_argument("--out", default="", help="записать в файл вместо stdout")
    args = ap.parse_args()
    use_utf8()

    version = (args.version or read_version()).lstrip("vV")
    text = build_text(version, args.exe, args.repo, args.commits, args.exe_corporate)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8", newline="\n")
        print(f"release_notes: записано в {args.out}")
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()
