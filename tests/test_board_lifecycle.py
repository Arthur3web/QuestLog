import server


def test_admin_can_archive_and_restore_board_but_member_cannot(client, board, make_user):
    board_id, _ = board
    active_board = client.post("/api/boards", json={"name": "Активная"}).get_json()

    archived = client.put(
        f"/api/boards/{board_id}/archive", json={"archived": True}
    )
    assert archived.status_code == 200
    assert archived.get_json()["archived"] is True
    admin_boards = {item["id"]: item for item in client.get("/api/boards").get_json()}
    assert admin_boards[board_id]["archived"] is True

    account = make_user(password="member-password")
    member = server.app.test_client()
    login = member.post(
        "/api/auth/login",
        json={"email": account["email"], "password": "member-password"},
    )
    assert login.status_code == 200

    member_boards = member.get("/api/boards").get_json()
    assert member_boards == []
    denied = member.put(
        f"/api/boards/{active_board['id']}/archive", json={"archived": True}
    )
    assert denied.status_code == 404

    restored = client.put(
        f"/api/boards/{board_id}/archive", json={"archived": False}
    )
    assert restored.status_code == 200
    assert restored.get_json()["archived"] is False


def test_cannot_archive_last_active_board(client, board):
    board_id, _ = board

    response = client.put(
        f"/api/boards/{board_id}/archive", json={"archived": True}
    )

    assert response.status_code == 400
    assert "последнюю активную доску" in response.get_json()["error"]
