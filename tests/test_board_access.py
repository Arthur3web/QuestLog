import datetime
from urllib.parse import parse_qs, urlsplit

import server

TEST_PASSWORD = "questlog-pass"


def signed_in_account(account):
    client = server.app.test_client()
    response = client.post(
        "/api/auth/login",
        json={"email": account["email"], "password": TEST_PASSWORD},
    )
    assert response.status_code == 200, response.get_json()
    return client


def test_legacy_boards_stay_shared_and_new_boards_are_private(client, board, make_user):
    legacy_id, _ = board
    owner_account = make_user("Владелец")
    owner = signed_in_account(owner_account)
    created = owner.post("/api/boards", json={"name": "Личная"})
    assert created.status_code == 201
    private_id = created.get_json()["id"]
    state = owner.get(f"/api/state?board_id={private_id}").get_json()
    assert {user["id"] for user in state["users"]} == {
        owner.get("/api/auth/status").get_json()["user"]["id"],
    }
    task = owner.post(
        "/api/tasks",
        json={
            "board_id": private_id,
            "column_id": state["columns"][0]["id"],
            "title": "Секретная задача",
            "assignee_id": state["users"][0]["id"],
            "due_date": datetime.date.today().isoformat(),
        },
    ).get_json()

    other = signed_in_account(make_user("Другой пользователь"))
    assert private_id not in {item["id"] for item in other.get("/api/boards").get_json()}
    assert other.get(f"/api/state?board_id={private_id}").status_code == 404
    assert other.get(f"/api/boards/{private_id}/project").status_code == 404
    assert other.get(f"/api/tasks/{task['id']}").status_code == 404
    assert other.get("/api/my-day").get_json()["tasks"] == []
    assert owner.get(f"/api/boards/{legacy_id}/project").get_json()["project"]["visibility"] == "shared"
    assert owner.get(f"/api/state?board_id={private_id}").status_code == 200


def test_reusable_invite_is_hashed_expires_and_can_be_revoked(client, make_user):
    owner = signed_in_account(make_user("Владелец"))
    board = owner.post("/api/boards", json={"name": "Команда"}).get_json()
    board_id = board["id"]

    response = owner.post(f"/api/boards/{board_id}/invites", json={})
    assert response.status_code == 201
    invite_url = response.get_json()["invite_url"]
    token = parse_qs(urlsplit(invite_url).query)["invite"][0]

    with server.app.app_context():
        db = server.get_db()
        stored = db.execute(
            "SELECT token_hash, expires_at FROM board_invites WHERE board_id=?",
            (board_id,),
        ).fetchone()
    assert stored["token_hash"] == server._hash_session_token(token)
    assert token not in stored["token_hash"]
    expires = datetime.datetime.fromisoformat(stored["expires_at"])
    now = datetime.datetime.fromisoformat(server.now_iso())
    assert now < expires <= now + datetime.timedelta(days=7, seconds=2)

    first = signed_in_account(make_user("Первый участник"))
    second = signed_in_account(make_user("Второй участник"))
    path = f"/api/board-invites/{token}/accept"
    assert first.post(path, json={}).status_code == 200
    assert second.post(path, json={}).status_code == 200
    assert board_id in {item["id"] for item in first.get("/api/boards").get_json()}
    assert first.get(f"/api/state?board_id={board_id}").status_code == 200
    assert first.post(f"/api/boards/{board_id}/invites", json={}).status_code == 403
    assert first.put(
        f"/api/boards/{board_id}", json={"name": "Не владелец"}
    ).status_code == 403

    members = owner.get(f"/api/boards/{board_id}/members").get_json()["members"]
    assert {member["name"] for member in members} == {
        "Владелец", "Первый участник", "Второй участник",
    }
    first_id = next(member["id"] for member in members if member["name"] == "Первый участник")
    owner_id = next(member["id"] for member in members if member["is_owner"])
    assert owner.delete(f"/api/boards/{board_id}/members/{first_id}").status_code == 200
    assert first.get(f"/api/state?board_id={board_id}").status_code == 404
    assert owner.delete(f"/api/boards/{board_id}/members/{owner_id}").status_code == 400

    assert owner.delete(f"/api/boards/{board_id}/invites").status_code == 200
    later = signed_in_account(make_user("Поздний участник"))
    assert later.post(path, json={}).status_code == 404

    expired = owner.post(f"/api/boards/{board_id}/invites", json={}).get_json()
    expired_token = parse_qs(urlsplit(expired["invite_url"]).query)["invite"][0]
    with server.app.app_context():
        db = server.get_db()
        db.execute(
            "UPDATE board_invites SET expires_at=? WHERE token_hash=?",
            ("2000-01-01T00:00:00", server._hash_session_token(expired_token)),
        )
        db.commit()
    assert later.post(
        f"/api/board-invites/{expired_token}/accept", json={}
    ).status_code == 404


def test_only_board_managers_can_change_members_or_invites(client, make_user):
    owner = signed_in_account(make_user("Владелец"))
    board_id = owner.post("/api/boards", json={"name": "Личная"}).get_json()["id"]
    other = signed_in_account(make_user("Не владелец"))

    assert other.post(f"/api/boards/{board_id}/invites", json={}).status_code == 404
    assert other.delete(f"/api/boards/{board_id}/invites").status_code == 404
    assert other.put(
        f"/api/boards/{board_id}", json={"name": "Переименовано"}
    ).status_code == 404


def test_admin_cannot_see_private_board_until_invited(client, make_user):
    owner = signed_in_account(make_user("Владелец"))
    board_id = owner.post("/api/boards", json={"name": "Личная"}).get_json()["id"]
    admin_account = make_user("Администратор", role="admin")
    admin = signed_in_account(admin_account)

    assert admin.get(f"/api/state?board_id={board_id}").status_code == 404
    assert admin.get(f"/api/boards/{board_id}/members").status_code == 404
    assert admin.post(f"/api/boards/{board_id}/invites", json={}).status_code == 404
    invite = owner.post(f"/api/boards/{board_id}/invites", json={}).get_json()
    token = parse_qs(urlsplit(invite["invite_url"]).query)["invite"][0]
    assert admin.post(f"/api/board-invites/{token}/accept", json={}).status_code == 200
    assert admin.get(f"/api/state?board_id={board_id}").status_code == 200
    board = next(
        item for item in admin.get("/api/boards").get_json()
        if item["id"] == board_id
    )
    assert board["can_manage"] is True
    assert admin.post(f"/api/boards/{board_id}/invites", json={}).status_code == 201


def test_task_moves_cannot_cross_into_a_board_without_access(client, make_user):
    source_owner = signed_in_account(make_user("Владелец источника"))
    source_board = source_owner.post("/api/boards", json={"name": "Источник"}).get_json()
    source_state = source_owner.get(
        f"/api/state?board_id={source_board['id']}"
    ).get_json()
    task = source_owner.post(
        "/api/tasks",
        json={
            "board_id": source_board["id"],
            "column_id": source_state["columns"][0]["id"],
            "title": "Карточка",
        },
    ).get_json()

    target_owner = signed_in_account(make_user("Владелец назначения"))
    target_board = target_owner.post("/api/boards", json={"name": "Назначение"}).get_json()
    target_column = target_owner.get(
        f"/api/state?board_id={target_board['id']}"
    ).get_json()["columns"][0]["id"]

    invited = signed_in_account(make_user("Участник источника"))
    invite = source_owner.post(
        f"/api/boards/{source_board['id']}/invites", json={}
    ).get_json()
    token = parse_qs(urlsplit(invite["invite_url"]).query)["invite"][0]
    assert invited.post(f"/api/board-invites/{token}/accept", json={}).status_code == 200

    move = invited.post(
        f"/api/tasks/{task['id']}/move",
        json={"column_id": target_column, "position": 0},
    )
    assert move.status_code == 404
    bulk_move = invited.post(
        "/api/tasks/bulk-move",
        json={
            "source_board_id": source_board["id"],
            "target_board_id": target_board["id"],
            "tag": "x",
        },
    )
    assert bulk_move.status_code == 404
    assert invited.get(f"/api/tasks/{task['id']}").get_json()["board_id"] == source_board["id"]
