"""Вход, регистрация, роли и защита API.

До первой регистрации база отвечает needs_setup: это обычный первый запуск.
Первый аккаунт становится администратором, следующие — участниками.
"""

import io
import sqlite3

import server

ADMIN = {"name": "Администратор", "email": "admin@example.com", "password": "questlog-pass"}
MEMBER = {"name": "Мария", "email": "maria@example.com", "password": "questlog-pass"}


def register(client, account):
    return client.post("/api/auth/register", json=account)


def login(client, email, password):
    return client.post("/api/auth/login", json={"email": email, "password": password})


# ------------------------------------------------------------
# Первый запуск и доступ
# ------------------------------------------------------------
def test_first_run_asks_for_first_account(bare_client):
    assert bare_client.get("/api/auth/status").get_json() == {
        "authenticated": False,
        "needs_setup": True,
        "user": None,
    }


def test_data_requires_sign_in(bare_client):
    assert bare_client.get("/api/boards").status_code == 401
    assert bare_client.post("/api/boards", json={"name": "x"}).status_code == 401
    assert bare_client.get("/api/users").status_code == 401
    assert bare_client.get("/api/admin/users").status_code == 401


def test_public_endpoints_stay_open(bare_client):
    assert bare_client.get("/api/health").status_code == 200
    assert bare_client.get("/").status_code == 200


def test_registration_signs_in_and_closes_setup(bare_client):
    response = register(bare_client, ADMIN)
    assert response.status_code == 201
    assert response.get_json()["user"]["role"] == "admin"
    assert bare_client.get("/api/boards").status_code == 200

    status = bare_client.get("/api/auth/status").get_json()
    assert status["authenticated"] is True
    assert status["needs_setup"] is False
    assert status["user"]["email"] == ADMIN["email"]


def test_first_account_claims_existing_participant(bare_client):
    """У базы без входа уже есть участник «Я». Первый аккаунт занимает его,
    чтобы исполнители старых задач не потерялись."""
    account = {"name": "Алексей", "email": "alex@example.com", "password": "questlog-pass"}
    user = register(bare_client, account).get_json()["user"]
    assert user["id"] == 1
    assert [u["name"] for u in bare_client.get("/api/users").get_json()] == ["Алексей"]


def test_second_registration_waits_for_approval(bare_client):
    """Регистрация больше не выдаёт доступ: администратор подтверждает заявку."""
    register(bare_client, ADMIN)
    second = register(bare_client, MEMBER)
    assert second.status_code == 202
    assert second.get_json() == {"pending": True}

    accounts = bare_client.get("/api/admin/users").get_json()
    pending = next(u for u in accounts if u["email"] == MEMBER["email"])
    assert pending["is_pending"] is True
    assert pending["role"] == "member"
    # Пока доступа нет, заявку не предлагают исполнителем и не пускают внутрь.
    assert "Мария" not in [u["name"] for u in bare_client.get("/api/users").get_json()]
    member = server.app.test_client()
    blocked = login(member, MEMBER["email"], MEMBER["password"])
    assert blocked.status_code == 403
    assert "подтвержд" in blocked.get_json()["error"]
    assert member.get("/api/boards").status_code == 401

    approved = bare_client.post(f"/api/admin/users/{pending['id']}/approve")
    assert approved.status_code == 200
    assert approved.get_json()["is_pending"] is False
    assert login(member, MEMBER["email"], MEMBER["password"]).status_code == 200
    assert member.get("/api/boards").status_code == 200


def test_admin_rejects_pending_registration(bare_client):
    register(bare_client, ADMIN)
    register(bare_client, MEMBER)
    pending = next(
        u
        for u in bare_client.get("/api/admin/users").get_json()
        if u["email"] == MEMBER["email"]
    )
    assert bare_client.delete(f"/api/admin/users/{pending['id']}").status_code == 200
    assert (
        login(server.app.test_client(), MEMBER["email"], MEMBER["password"]).status_code
        == 401
    )
    assert bare_client.post(f"/api/admin/users/{pending['id']}/approve").status_code == 404


def test_existing_accounts_keep_access_after_approval_migration(tmp_path, monkeypatch):
    """База до заявок: у уже работающих учётных записей доступ сохраняется."""
    db_path = tmp_path / "legacy.db"
    monkeypatch.setattr(server, "DB_PATH", str(db_path))
    server.init_db()
    conn = sqlite3.connect(db_path)
    conn.execute(
        """INSERT INTO users (name, color, created_at, email, password_hash, role, is_active)
           VALUES ('Старый', '#6E56CF', '2024-01-01T00:00:00', 'old@example.com', 'hash', 'member', 1)"""
    )
    conn.execute("ALTER TABLE users DROP COLUMN approved_at")
    conn.commit()
    server.migrate_db(conn)
    approved_at = conn.execute(
        "SELECT approved_at FROM users WHERE email='old@example.com'"
    ).fetchone()[0]
    conn.close()
    assert approved_at == "2024-01-01T00:00:00"


def test_registration_validations(bare_client):
    base = {"name": "Аня", "email": "anya@example.com", "password": "questlog-pass"}
    assert register(bare_client, {**base, "name": " "}).status_code == 400
    assert register(bare_client, {**base, "email": "не почта"}).status_code == 400
    assert register(bare_client, {**base, "password": "short"}).status_code == 400
    assert register(bare_client, base).status_code == 201
    assert register(bare_client, base).status_code == 409


# ------------------------------------------------------------
# Вход и выход
# ------------------------------------------------------------
def test_logout_ends_session_and_login_restores_it(bare_client):
    register(bare_client, MEMBER)
    assert bare_client.post("/api/auth/logout").get_json() == {"ok": True}
    assert bare_client.get("/api/boards").status_code == 401

    assert login(bare_client, MEMBER["email"], "wrong-password").status_code == 401
    assert login(bare_client, MEMBER["email"], MEMBER["password"]).status_code == 200
    assert bare_client.get("/api/boards").status_code == 200


def test_login_is_case_insensitive_for_email(bare_client):
    register(bare_client, MEMBER)
    bare_client.post("/api/auth/logout")
    assert login(bare_client, MEMBER["email"].upper(), MEMBER["password"]).status_code == 200


def test_author_of_comment_is_signed_in_user(client, board, admin_id):
    board_id, cols = board
    task = client.post(
        "/api/tasks",
        json={"board_id": board_id, "column_id": cols["Todo"], "title": "Обсудить"},
    ).get_json()
    comment = client.post(
        f"/api/tasks/{task['id']}/comments", json={"text": "Готово", "user_id": 999}
    ).get_json()
    assert comment["user_id"] == admin_id


# ------------------------------------------------------------
# Роли
# ------------------------------------------------------------
def test_member_changes_own_password_and_keeps_session(bare_client):
    """Пароль меняет сам пользователь: текущая сессия жива, остальные — нет."""
    register(bare_client, ADMIN)
    bare_client.post("/api/admin/users", json=MEMBER)

    member = server.app.test_client()
    assert login(member, MEMBER["email"], MEMBER["password"]).status_code == 200
    other = server.app.test_client()
    assert login(other, MEMBER["email"], MEMBER["password"]).status_code == 200

    changed = member.post(
        "/api/auth/password",
        json={"current_password": MEMBER["password"], "new_password": "member-questlog-pass"},
    )
    assert changed.status_code == 200
    assert member.get("/api/boards").status_code == 200, "своя сессия остаётся"
    assert other.get("/api/boards").status_code == 401, "другие сеансы закрыты"

    assert login(server.app.test_client(), MEMBER["email"], MEMBER["password"]).status_code == 401
    assert login(
        server.app.test_client(), MEMBER["email"], "member-questlog-pass"
    ).status_code == 200


def test_password_change_validations(bare_client):
    register(bare_client, ADMIN)

    def change(current, new):
        return bare_client.post(
            "/api/auth/password",
            json={"current_password": current, "new_password": new},
        )

    assert change("wrong-password", "new-questlog-pass").status_code == 400
    assert change(ADMIN["password"], "short").status_code == 400
    assert change(ADMIN["password"], ADMIN["password"]).status_code == 400
    # Неудачные попытки не выкидывают из приложения.
    assert bare_client.get("/api/boards").status_code == 200


def test_password_change_requires_sign_in(bare_client):
    response = bare_client.post(
        "/api/auth/password",
        json={"current_password": "whatever", "new_password": "new-questlog-pass"},
    )
    assert response.status_code == 401


def test_member_cannot_manage_users_or_restore_backup(bare_client):
    register(bare_client, ADMIN)
    created = bare_client.post("/api/admin/users", json=MEMBER)
    assert created.status_code == 201
    member_id = created.get_json()["id"]

    member = server.app.test_client()
    assert login(member, MEMBER["email"], MEMBER["password"]).status_code == 200
    assert member.get("/api/admin/users").status_code == 403
    assert member.post("/api/admin/users", json={**MEMBER, "email": "x@example.com"}).status_code == 403
    assert member.post(f"/api/admin/users/{member_id}/approve").status_code == 403
    assert member.put(f"/api/admin/users/{member_id}", json={"role": "admin"}).status_code == 403
    assert member.delete(f"/api/admin/users/{member_id}").status_code == 403
    restore = member.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(b"PK\x03\x04broken"), "backup.zip")},
        content_type="multipart/form-data",
    )
    assert restore.status_code == 403
    # Обычная работа участнику доступна.
    assert member.get("/api/boards").status_code == 200


def test_admin_resets_password_and_revokes_sessions(bare_client):
    register(bare_client, ADMIN)
    member = bare_client.post("/api/admin/users", json=MEMBER).get_json()

    member_client = server.app.test_client()
    assert login(member_client, MEMBER["email"], MEMBER["password"]).status_code == 200
    assert member_client.get("/api/boards").status_code == 200

    reset = bare_client.post(
        f"/api/admin/users/{member['id']}/password", json={"password": "new-questlog-pass"}
    )
    assert reset.status_code == 200
    assert member_client.get("/api/boards").status_code == 401
    assert login(member_client, MEMBER["email"], MEMBER["password"]).status_code == 401
    assert login(member_client, MEMBER["email"], "new-questlog-pass").status_code == 200


def test_deactivated_user_cannot_sign_in(bare_client):
    register(bare_client, ADMIN)
    member = bare_client.post("/api/admin/users", json=MEMBER).get_json()
    assert bare_client.put(f"/api/admin/users/{member['id']}", json={"is_active": False}).status_code == 200

    member_client = server.app.test_client()
    response = login(member_client, MEMBER["email"], MEMBER["password"])
    assert response.status_code == 403
    assert "отключена" in response.get_json()["error"]


def test_last_admin_cannot_be_demoted_deactivated_or_deleted(client, admin_id):
    assert client.put(f"/api/admin/users/{admin_id}", json={"role": "member"}).status_code == 400
    assert client.put(f"/api/admin/users/{admin_id}", json={"is_active": False}).status_code == 400
    assert client.delete(f"/api/admin/users/{admin_id}").status_code == 400


def test_second_admin_allows_demoting_the_first(client, admin_id, make_user):
    make_user("Второй", role="admin")
    assert client.put(f"/api/admin/users/{admin_id}", json={"role": "member"}).status_code == 200


def test_admin_promotes_member_and_changes_name(client, make_user):
    member = make_user("Мария")
    updated = client.put(
        f"/api/admin/users/{member['id']}", json={"role": "admin", "name": "Мария П."}
    )
    assert updated.status_code == 200
    assert updated.get_json()["role"] == "admin"
    assert updated.get_json()["name"] == "Мария П."
    assert client.put(f"/api/admin/users/{member['id']}", json={"role": "owner"}).status_code == 400
    assert client.put("/api/admin/users/999999", json={"role": "member"}).status_code == 404


def test_member_cannot_change_public_link(client, board, make_user):
    """Публичная ссылка выкладывает документацию наружу — решает администратор."""
    board_id, _ = board
    member_account = make_user("Мария")
    member = server.app.test_client()
    assert login(member, member_account["email"], "questlog-pass").status_code == 200

    assert member.put(
        f"/api/boards/{board_id}/sharing", json={"is_public": True}
    ).status_code == 403
    assert client.get(f"/api/boards/{board_id}/project").get_json()["project"][
        "docs_public"
    ] is False

    assert client.put(
        f"/api/boards/{board_id}/sharing", json={"is_public": True}
    ).status_code == 200


def test_public_project_docs_stay_open_without_login(client, board):
    board_id, _ = board
    token = client.put(
        f"/api/boards/{board_id}/sharing", json={"is_public": True}
    ).get_json()["public_token"]
    guest = server.app.test_client()
    assert guest.get(f"/public/docs/{token}").status_code == 200
