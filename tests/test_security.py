"""Защита локального приложения от чужих страниц и порча полей.

Приложение не имеет аутентификации: его защищает только то, что оно
слушает 127.0.0.1. Поэтому важно, чтобы запросы с других сайтов и по
чужому домену отклонялись, а поля, попадающие в разметку и в заголовки
скачивания, очищались.
"""

import io
import re


def test_mutation_from_foreign_origin_rejected(client):
    """Форма с чужой страницы не должна менять данные: CORS такой POST не
    останавливает, значит проверять Origin обязан сервер."""
    before = client.get("/api/boards").get_json()
    response = client.post(
        "/api/boards", json={"name": "чужая доска"}, headers={"Origin": "http://evil.example"}
    )
    assert response.status_code == 403
    assert client.get("/api/boards").get_json() == before


def test_multipart_upload_from_foreign_origin_rejected(client):
    """Самое опасное: восстановление базы из чужого архива по форме."""
    response = client.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(b"PK\x03\x04broken"), "backup.zip")},
        headers={"Origin": "http://evil.example"},
        content_type="multipart/form-data",
    )
    assert response.status_code == 403


def test_cross_site_fetch_metadata_rejected(client):
    """Origin может отсутствовать, но браузер всё равно помечает запрос."""
    response = client.post(
        "/api/boards", json={"name": "x"}, headers={"Sec-Fetch-Site": "cross-site"}
    )
    assert response.status_code == 403


def test_mutation_from_own_page_allowed(client):
    response = client.post(
        "/api/boards", json={"name": "Своя доска"}, headers={"Origin": "http://localhost"}
    )
    assert response.status_code == 201


def test_foreign_host_rejected(client):
    """DNS rebinding: чужой домен, указывающий на 127.0.0.1, не должен
    читать базу как свой сайт."""
    assert client.get("/api/boards", headers={"Host": "evil.example"}).status_code == 403


def test_public_docs_page_unavailable_on_foreign_host(client, board):
    board_id, _columns = board
    token = client.put(
        f"/api/boards/{board_id}/sharing", json={"is_public": True}
    ).get_json()["public_token"]
    assert client.get(f"/public/docs/{token}", headers={"Host": "evil.example"}).status_code == 403


def test_user_color_forced_to_hex(client):
    """Цвет попадает в style="background:…" и не должен уметь вырваться
    из атрибута."""
    response = client.post(
        "/api/users", json={"name": "Плохой", "color": 'red" onmouseover="alert(1)'}
    )
    assert response.status_code == 201
    assert re.fullmatch(r"#[0-9a-f]{6}", response.get_json()["color"])

    assert client.post("/api/users", json={"name": "Хороший", "color": "#00FF88"}).get_json()[
        "color"
    ] == "#00ff88"


def test_attachment_name_is_cleaned(client, board):
    """Имя вложения идёт в заголовок скачивания и в разметку — путь и
    служебные символы из него убираются."""
    board_id, columns = board
    task = client.post(
        "/api/tasks",
        json={"board_id": board_id, "column_id": columns["Todo"], "title": "Файл"},
    ).get_json()
    response = client.post(
        f"/api/tasks/{task['id']}/attachments",
        data={"file": (io.BytesIO(b"x"), '../evil"><img src=x onerror=alert(1)>.txt')},
        content_type="multipart/form-data",
    )
    assert response.status_code == 201
    name = response.get_json()["filename"]
    assert "/" not in name and "\\" not in name
    assert not any(char in name for char in '<>"|?*')


def test_bad_duration_is_rejected(client, board):
    """Строка вместо числа в длительности — 400, а не падение с 500."""
    board_id, columns = board
    task = client.post(
        "/api/tasks",
        json={"board_id": board_id, "column_id": columns["Todo"], "title": "Время"},
    ).get_json()
    entry = client.post(
        f"/api/tasks/{task['id']}/timer/start", json={"user_id": None}
    ).get_json()
    client.post(f"/api/tasks/{task['id']}/timer/stop")

    response = client.put(f"/api/time-entries/{entry['id']}", json={"duration_seconds": "abc"})
    assert response.status_code == 400
