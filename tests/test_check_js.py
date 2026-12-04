"""Тесты CRLF-гарда из check_js.py.

Гард смотрит именно индекс Git: рабочий файл с CRLF при autocrlf может быть
нормализован при добавлении, а уже попавший в индекс CRLF-блоб уйдёт в коммит.
Поэтому тесты собирают временный репозиторий и кладут в индекс сырой блоб
через hash-object/update-index, не запуская фильтры git add.
"""

import shutil
import subprocess

import pytest

import check_js

pytestmark = pytest.mark.skipif(
    shutil.which("git") is None, reason="для проверки индекса нужен git"
)


def git(repo, *args):
    return subprocess.run(
        ["git", *args],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )


@pytest.fixture()
def crlf_repo(tmp_path, monkeypatch):
    """Временный git-репозиторий с CRLF-блобом в индексе.

    Файл создаётся с байтами CRLF, а в индекс попадает через hash-object
    с --no-filters: так проверяется реально опасный блоб, а не результат
    нормализации git add.
    """

    def make(filename, content):
        repo = tmp_path / "repo"
        repo.mkdir()
        git(repo, "init", "-q")
        (repo / ".gitattributes").write_text(
            "*.txt text\n*.bat text eol=crlf\n",
            encoding="utf-8",
            newline="\n",
        )
        git(repo, "add", ".gitattributes")
        (repo / filename).write_bytes(content)
        blob = git(repo, "hash-object", "-w", "--no-filters", filename).stdout.strip()
        git(
            repo,
            "update-index",
            "--add",
            "--cacheinfo",
            f"100644,{blob},{filename}",
        )
        monkeypatch.setattr(check_js, "ROOT", repo)
        return repo

    return make


def test_crlf_blob_in_index_fails_check(crlf_repo):
    crlf_repo("notes.txt", b"first\r\nsecond\r\n")

    checked, bad = check_js.tracked_crlf_files()
    assert checked is True
    assert bad == ["notes.txt (i/crlf)"]
    assert check_js.main() == 1


def test_crlf_bat_is_exempt_from_index_check(crlf_repo, monkeypatch):
    crlf_repo("run.bat", b"@echo off\r\nrem test\r\n")

    checked, bad = check_js.tracked_crlf_files()
    assert checked is True
    assert bad == []
    # Дальше main проверяет JS; в тестовом репозитории его нет, а node
    # может отсутствовать на машине. Достаточно дойти до конца гарда.
    monkeypatch.setattr(check_js, "find_node", lambda: None)
    assert check_js.main() == 0
