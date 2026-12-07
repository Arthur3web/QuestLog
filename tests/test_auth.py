"""Вход, регистрация, роли и защита API.

До первой регистрации база отвечает needs_setup: это обычный первый запуск.
Первый аккаунт становится суперадминистратором, следующие — участниками.
"""

import io
import sqlite3
import threading
import time

import server

ADMIN = {"name": "Администратор", "email": "admin@example.com", "password": "questlog-pass"}
MEMBER = {"name": "Мария", "email": "maria@example.com", "password": "questlog-pass"}


def register(client, account):
    return client.post("/api/auth/register", json=account)


def login(client, email, password, headers=None):
    return client.post(
        "/api/auth/login",
        json={"email": email, "password": password},
        headers=headers,
    )


# ------------------------------------------------------------
# Первый запуск и доступ
# ------------------------------------------------------------
def test_first_run_asks_for_first_account(bare_client):
    assert bare_client.get("/api/auth/status").get_json() == {
        "authenticated": False,
        "edition": "corporate",
        "needs_setup": True,
        "pending_users": 0,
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
    assert response.get_json()["user"]["role"] == "superadmin"
    assert bare_client.get("/api/boards").status_code == 200

    status = bare_client.get("/api/auth/status").get_json()
    assert status["authenticated"] is True
    assert status["needs_setup"] is False
    assert status["user"]["email"] == ADMIN["email"]


def test_personal_edition_starts_without_account_setup(personal_client):
    status = personal_client.get("/api/auth/status").get_json()
    assert status["edition"] == "personal"
    assert status["authenticated"] is True
    assert status["needs_setup"] is False
    assert status["user"]["role"] == "superadmin"
    assert status["user"]["name"] == "Я"
    assert personal_client.get("/api/boards").status_code == 200
    assert [user["name"] for user in personal_client.get("/api/users").get_json()] == [
        "Я"
    ]
    for path in ("/api/auth/register", "/api/auth/login", "/api/auth/logout", "/api/auth/password"):
        assert personal_client.post(path, json={}).status_code == 404
    assert personal_client.get("/api/admin/users").status_code == 404
    assert personal_client.get("/api/update").status_code == 404


def test_personal_edition_excludes_older_team_accounts(
    client, make_user, board, monkeypatch
):
    member = make_user(name="Сотрудник")
    board_id, _ = board
    monkeypatch.setattr(server, "APP_EDITION", "personal")
    owner_name = client.get("/api/auth/status").get_json()["user"]["name"]

    assert [user["name"] for user in client.get("/api/users").get_json()] == [
        owner_name
    ]
    state = client.get(f"/api/state?board_id={board_id}").get_json()
    assert [user["name"] for user in state["users"]] == [owner_name]
    assert client.get(f"/api/boards/{board_id}/members").status_code == 404
    assert client.get("/api/board-invites/example/accept").status_code == 404
    member_client = server.app.test_client()
    assert login(member_client, member["email"], MEMBER["password"]).status_code == 404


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
    state_users = bare_client.get("/api/state").get_json()["users"]
    assert "Мария" not in [u["name"] for u in state_users]
    member = server.app.test_client()
    blocked = login(member, MEMBER["email"], MEMBER["password"])
    assert blocked.status_code == 403
    assert "подтвержд" in blocked.get_json()["error"]
    assert member.get("/api/boards").status_code == 401

    approved = bare_client.post(f"/api/admin/users/{pending['id']}/approve")
    assert approved.status_code == 200
    assert approved.get_json()["is_pending"] is False
    state_users = bare_client.get("/api/state").get_json()["users"]
    assert "Мария" in [u["name"] for u in state_users]
    assert login(member, MEMBER["email"], MEMBER["password"]).status_code == 200
    assert member.get("/api/boards").status_code == 200


def test_registration_is_throttled_per_address(bare_client, monkeypatch):
    """Спам заявками с одного адреса упирается в лимит, соседний адрес — нет."""
    monkeypatch.setattr(server, "REGISTRATION_ATTEMPT_LIMIT", 2)
    register(bare_client, ADMIN)
    headers = {"X-Forwarded-For": "203.0.113.7"}

    def submit(index, request_headers=headers):
        return bare_client.post(
            "/api/auth/register",
            json={
                "name": f"Гость {index}",
                "email": f"guest{index}@example.com",
                "password": "questlog-pass",
            },
            headers=request_headers,
        )

    assert submit(1).status_code == 202
    assert submit(2).status_code == 202
    blocked = submit(3)
    assert blocked.status_code == 429
    assert "Слишком много попыток регистрации" in blocked.get_json()["error"]

    # Ограничение считается по адресу: с другого заявка проходит.
    assert submit(3, {"X-Forwarded-For": "203.0.113.8"}).status_code == 202


def test_rejected_registration_does_not_spend_rate_budget(bare_client, monkeypatch):
    """Повтор занятой почты не съедает лимит, настоящие заявки проходят."""
    monkeypatch.setattr(server, "REGISTRATION_ATTEMPT_LIMIT", 2)
    register(bare_client, ADMIN)
    headers = {"X-Forwarded-For": "198.51.100.90"}

    for _ in range(4):
        assert (
            bare_client.post(
                "/api/auth/register", json=ADMIN, headers=headers
            ).status_code
            == 409
        )

    for index in range(2):
        response = bare_client.post(
            "/api/auth/register",
            json={
                "name": f"Гость {index}",
                "email": f"guest{index}@example.com",
                "password": "questlog-pass",
            },
            headers=headers,
        )
        assert response.status_code == 202

    # Для настоящих заявок лимит по-прежнему действует.
    assert (
        bare_client.post(
            "/api/auth/register",
            json={
                "name": "Третий",
                "email": "guest3@example.com",
                "password": "questlog-pass",
            },
            headers=headers,
        ).status_code
        == 429
    )


def test_registration_global_limit_ignores_address_rotation(bare_client, monkeypatch):
    """Смена адреса в заголовке не обходит общий предел частоты заявок."""
    monkeypatch.setattr(server, "REGISTRATION_GLOBAL_LIMIT", 3)
    monkeypatch.setattr(server, "REGISTRATION_ATTEMPT_LIMIT", 10)
    register(bare_client, ADMIN)

    def submit(index):
        return bare_client.post(
            "/api/auth/register",
            json={
                "name": f"Гость {index}",
                "email": f"guest{index}@example.com",
                "password": "questlog-pass",
            },
            headers={"X-Forwarded-For": f"203.0.113.{index}"},
        )

    assert submit(1).status_code == 202
    assert submit(2).status_code == 202
    blocked = submit(3)
    assert blocked.status_code == 429
    assert "Слишком много попыток регистрации" in blocked.get_json()["error"]
    # Новый адрес уже не помогает: общий лимит исчерпан.
    assert submit(4).status_code == 429


def test_registration_flood_cannot_fill_admin_panel(bare_client, monkeypatch):
    """Поток заявок с разных адресов не создаёт гору неподтверждённых строк."""
    monkeypatch.setattr(server, "MAX_PENDING_USERS", 3)
    monkeypatch.setattr(server, "REGISTRATION_GLOBAL_LIMIT", 50)
    monkeypatch.setattr(server, "REGISTRATION_ATTEMPT_LIMIT", 50)
    register(bare_client, ADMIN)

    statuses = []
    for index in range(20):
        response = bare_client.post(
            "/api/auth/register",
            json={
                "name": f"Гость {index}",
                "email": f"flood{index}@example.com",
                "password": "questlog-pass",
            },
            headers={"X-Forwarded-For": f"203.0.113.{index}"},
        )
        statuses.append(response.status_code)

    assert statuses.count(202) == 3, "приняты только заявки в пределах ожидающих"
    assert statuses.count(429) == 17
    pending = [
        user
        for user in bare_client.get("/api/admin/users").get_json()
        if user["is_pending"]
    ]
    assert len(pending) == 3, "панель не наполняется сверх предела"


def test_parallel_registrations_cannot_exceed_pending_limit(client, monkeypatch):
    """Одновременные заявки не проскакивают мимо предела ожидающих."""
    limit = 3
    count = 10
    already_pending = limit - 1
    free_slots = limit - already_pending
    monkeypatch.setattr(server, "MAX_PENDING_USERS", limit)
    # Общий лимит частоты не должен вмешиваться: администратор, уже
    # ожидающие заявки и все параллельные — в его пределах.
    monkeypatch.setattr(server, "REGISTRATION_GLOBAL_LIMIT", count + limit + 1)

    # Предел должен учитывать заявки, которые ждали подтверждения до
    # этого: иначе параллельная пачка проверит только саму себя.
    for index in range(already_pending):
        response = register(
            client,
            {
                "name": f"Ранний гость {index}",
                "email": f"early{index}@example.com",
                "password": "questlog-pass",
            },
        )
        assert response.status_code == 202

    # Все изменяющие запросы сейчас сериализует BACKUP_LOCK. Пауза в
    # хэшировании нужна, чтобы тест поймал гонку, если эта сериализация
    # исчезнет: тогда все потоки успеют увидеть неполный предел.
    original_hash = server.hash_password

    def slow_hash(password):
        time.sleep(0.15)
        return original_hash(password)

    monkeypatch.setattr(server, "hash_password", slow_hash)

    start = threading.Barrier(count)
    codes = [None] * count

    def submit(index):
        thread_client = server.app.test_client()
        start.wait(timeout=5)
        codes[index] = thread_client.post(
            "/api/auth/register",
            json={
                "name": f"Гость {index}",
                "email": f"parallel{index}@example.com",
                "password": "questlog-pass",
            },
            headers={"X-Forwarded-For": f"198.51.100.{index + 1}"},
        ).status_code

    threads = [threading.Thread(target=submit, args=(index,)) for index in range(count)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert None not in codes, "все потоки завершили регистрацию"
    assert codes.count(202) == free_slots
    assert codes.count(429) == count - free_slots
    pending = [
        user
        for user in client.get("/api/admin/users").get_json()
        if user["is_pending"]
    ]
    assert len(pending) == limit, "панель не наполняется сверх предела"


def test_parallel_first_registrations_create_one_admin(bare_client, monkeypatch):
    """Две одновременные регистрации на чистой базе не создают двух админов."""
    accounts = [
        {"name": "Первый", "email": "first@example.com", "password": "questlog-pass"},
        {"name": "Второй", "email": "second@example.com", "password": "questlog-pass"},
    ]

    original_hash = server.hash_password

    def slow_hash(password):
        time.sleep(0.15)
        return original_hash(password)

    monkeypatch.setattr(server, "hash_password", slow_hash)

    start = threading.Barrier(len(accounts))
    codes = [None] * len(accounts)

    def submit(index):
        thread_client = server.app.test_client()
        start.wait(timeout=5)
        codes[index] = thread_client.post(
            "/api/auth/register", json=accounts[index]
        ).status_code

    threads = [
        threading.Thread(target=submit, args=(index,))
        for index in range(len(accounts))
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert None not in codes, "обе регистрации завершились"
    assert sorted(codes) == [201, 202], "только первая регистрация стала админом"

    with sqlite3.connect(server.DB_PATH) as db:
        rows = db.execute(
            "SELECT email, role, approved_at FROM users WHERE password_hash != ''"
        ).fetchall()

    assert len(rows) == 2, "обе регистрации сохранены"
    assert {row[0] for row in rows} == {account["email"] for account in accounts}
    assert len([row for row in rows if row[1] == "superadmin"]) == 1
    assert len([row for row in rows if row[2] is None]) == 1


def test_registration_global_budget_is_not_evicted(bare_client, monkeypatch):
    """Поток чужих ключей не вытесняет общий лимит и не даёт новых заявок."""
    monkeypatch.setattr(server, "MAX_TRACKED_ATTEMPTS", 3)
    monkeypatch.setattr(server, "REGISTRATION_GLOBAL_LIMIT", 2)
    monkeypatch.setattr(server, "REGISTRATION_ATTEMPT_LIMIT", 100)
    register(bare_client, ADMIN)

    # Заполняем словарь до предела ключами, которые старше общего счётчика.
    for index in range(10):
        server._reserve_attempts(((("login", f"flood{index}@example.com"), 5),))

    def submit(index):
        return bare_client.post(
            "/api/auth/register",
            json={
                "name": f"Гость {index}",
                "email": f"guest{index}@example.com",
                "password": "questlog-pass",
            },
        )

    assert submit(1).status_code == 202
    blocked = submit(2)
    assert blocked.status_code == 429
    assert "Слишком много попыток регистрации" in blocked.get_json()["error"]
    with server._ATTEMPTS_LOCK:
        assert ("register-global", "all") in server._ATTEMPTS
        assert len(server._ATTEMPTS) <= 3


def test_pending_requests_are_capped_but_admin_creation_works(bare_client, monkeypatch):
    monkeypatch.setattr(server, "MAX_PENDING_USERS", 1)
    register(bare_client, ADMIN)

    def submit(email):
        return bare_client.post(
            "/api/auth/register",
            json={"name": "Гость", "email": email, "password": "questlog-pass"},
            headers={"X-Forwarded-For": "203.0.113.9"},
        )

    assert submit("one@example.com").status_code == 202
    capped = submit("two@example.com")
    assert capped.status_code == 429
    assert "Слишком много заявок" in capped.get_json()["error"]

    # Панель администратора не упирается в предел заявок.
    assert bare_client.post("/api/admin/users", json=MEMBER).status_code == 201

    # Подтверждение или отклонение освобождает место новой заявке.
    pending = next(
        u
        for u in bare_client.get("/api/admin/users").get_json()
        if u["email"] == "one@example.com"
    )
    assert bare_client.delete(f"/api/admin/users/{pending['id']}").status_code == 200
    assert submit("two@example.com").status_code == 202


def test_admin_sees_pending_count_in_status(bare_client):
    """Кнопка «Пользователи» берёт число заявок из статуса сессии."""
    register(bare_client, ADMIN)
    assert bare_client.get("/api/auth/status").get_json()["pending_users"] == 0

    register(bare_client, MEMBER)
    assert bare_client.get("/api/auth/status").get_json()["pending_users"] == 1

    pending = next(
        u
        for u in bare_client.get("/api/admin/users").get_json()
        if u["email"] == MEMBER["email"]
    )
    assert bare_client.delete(f"/api/admin/users/{pending['id']}").status_code == 200
    assert bare_client.get("/api/auth/status").get_json()["pending_users"] == 0

    register(bare_client, MEMBER)
    pending = next(
        u
        for u in bare_client.get("/api/admin/users").get_json()
        if u["email"] == MEMBER["email"]
    )
    assert bare_client.post(f"/api/admin/users/{pending['id']}/approve").status_code == 200
    assert bare_client.get("/api/auth/status").get_json()["pending_users"] == 0

    # Участнику счётчик заявок не выдаётся.
    member = server.app.test_client()
    assert login(member, MEMBER["email"], MEMBER["password"]).status_code == 200
    assert member.get("/api/auth/status").get_json()["pending_users"] == 0


def test_admin_rejects_pending_registration(bare_client):
    register(bare_client, ADMIN)
    register(bare_client, MEMBER)
    assert bare_client.get("/api/auth/status").get_json()["pending_users"] == 1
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


def test_login_is_throttled_by_email(bare_client, monkeypatch):
    """Три неудачи — и даже верный пароль временно не пускает."""
    monkeypatch.setattr(server, "LOGIN_ATTEMPT_LIMIT", 3)
    register(bare_client, ADMIN)
    assert bare_client.post("/api/admin/users", json=MEMBER).status_code == 201
    bare_client.post("/api/auth/logout")

    for _ in range(3):
        assert login(bare_client, ADMIN["email"], "wrong-password").status_code == 401
    blocked = login(bare_client, ADMIN["email"], ADMIN["password"])
    assert blocked.status_code == 429
    assert "Слишком много попыток входа" in blocked.get_json()["error"]
    assert int(blocked.headers["Retry-After"]) > 0
    # Ограничение считается по почте: другой аккаунт входит как обычно.
    assert login(bare_client, MEMBER["email"], MEMBER["password"]).status_code == 200


def test_successful_login_clears_failed_attempts(bare_client, monkeypatch):
    monkeypatch.setattr(server, "LOGIN_ATTEMPT_LIMIT", 3)
    register(bare_client, ADMIN)
    bare_client.post("/api/auth/logout")

    for _ in range(2):
        assert login(bare_client, ADMIN["email"], "wrong-password").status_code == 401
    assert login(bare_client, ADMIN["email"], ADMIN["password"]).status_code == 200
    bare_client.post("/api/auth/logout")

    for _ in range(2):
        assert login(bare_client, ADMIN["email"], "wrong-password").status_code == 401
    assert login(bare_client, ADMIN["email"], ADMIN["password"]).status_code == 200


def test_parallel_login_attempts_cannot_exceed_limit(bare_client, monkeypatch):
    """Пачка одновременных входов не должна проскочить мимо лимита."""
    monkeypatch.setattr(server, "LOGIN_ATTEMPT_LIMIT", 3)
    register(bare_client, ADMIN)
    bare_client.post("/api/auth/logout")

    checks = []
    checks_lock = threading.Lock()
    original_verify = server.verify_password

    def counting_verify(password, stored):
        with checks_lock:
            checks.append(stored)
        time.sleep(0.1)
        return original_verify(password, stored)

    monkeypatch.setattr(server, "verify_password", counting_verify)

    start = threading.Barrier(10)
    statuses = []
    statuses_lock = threading.Lock()

    def attempt():
        client = server.app.test_client()
        start.wait()
        code = login(client, ADMIN["email"], "wrong-password").status_code
        with statuses_lock:
            statuses.append(code)

    threads = [threading.Thread(target=attempt) for _ in range(10)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(checks) == 3, "пароль проверяли только в пределах лимита"
    assert statuses.count(401) == 3
    assert statuses.count(429) == 7


def test_login_address_budget_stops_key_flood(bare_client, monkeypatch):
    """Поток входов разными почтами не даёт целевой почте лишних попыток."""
    monkeypatch.setattr(server, "LOGIN_ADDRESS_LIMIT", 3)
    register(bare_client, ADMIN)
    bare_client.post("/api/auth/logout")

    flooded = {"X-Forwarded-For": "198.51.100.10"}
    for index in range(3):
        assert (
            login(
                bare_client,
                f"nobody{index}@example.com",
                "wrong-password",
                headers=flooded,
            ).status_code
            == 401
        )

    blocked = login(bare_client, ADMIN["email"], ADMIN["password"], headers=flooded)
    assert blocked.status_code == 429
    assert "Слишком много попыток входа" in blocked.get_json()["error"]

    # Другой адрес не пострадал.
    other = {"X-Forwarded-For": "198.51.100.11"}
    assert (
        login(bare_client, ADMIN["email"], "wrong-password", headers=other).status_code
        == 401
    )


def test_address_budget_survives_key_eviction(bare_client, monkeypatch):
    """Вытеснение ключей при пределе памяти не сбрасывает бюджет адреса."""
    monkeypatch.setattr(server, "LOGIN_ADDRESS_LIMIT", 2)
    monkeypatch.setattr(server, "MAX_TRACKED_ATTEMPTS", 2)
    register(bare_client, ADMIN)
    bare_client.post("/api/auth/logout")

    address = "198.51.100.44"
    headers = {"X-Forwarded-For": address}
    assert (
        login(bare_client, "first@example.com", "wrong-password", headers=headers).status_code
        == 401
    )
    assert (
        login(bare_client, "second@example.com", "wrong-password", headers=headers).status_code
        == 401
    )

    blocked = login(bare_client, ADMIN["email"], "wrong-password", headers=headers)
    assert blocked.status_code == 429
    with server._ATTEMPTS_LOCK:
        assert ("login-address", address) in server._ATTEMPTS
        assert len(server._ATTEMPTS) <= 2


def test_attempt_reservation_is_atomic():
    """Резервирование — одна операция: лишние параллельные попытки не проходят."""
    slot = ("login", "parallel@example.com")
    results = []
    results_lock = threading.Lock()

    def reserve():
        delay = server._reserve_attempt(slot, 3)
        with results_lock:
            results.append(delay)

    threads = [threading.Thread(target=reserve) for _ in range(10)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(results) == 10
    assert sum(1 for delay in results if delay == 0) == 3


def test_tracked_attempt_keys_are_capped(monkeypatch):
    monkeypatch.setattr(server, "MAX_TRACKED_ATTEMPTS", 5)
    for index in range(20):
        server._reserve_attempt(("login", f"guest{index}@example.com"), 5)
    with server._ATTEMPTS_LOCK:
        assert len(server._ATTEMPTS) == 5


def test_login_throttle_expires_after_window(bare_client, monkeypatch):
    monkeypatch.setattr(server, "LOGIN_ATTEMPT_LIMIT", 1)
    monkeypatch.setattr(server, "ATTEMPT_WINDOW_SECONDS", 0.3)
    register(bare_client, ADMIN)
    bare_client.post("/api/auth/logout")

    assert login(bare_client, ADMIN["email"], "wrong-password").status_code == 401
    assert login(bare_client, ADMIN["email"], ADMIN["password"]).status_code == 429
    time.sleep(0.4)
    assert login(bare_client, ADMIN["email"], ADMIN["password"]).status_code == 200


def test_session_cookie_is_secure_behind_https_tunnel(bare_client):
    """За туннелем TLS терминируется до сервера: cookie всё равно Secure."""
    register(bare_client, ADMIN)
    bare_client.post("/api/auth/logout")

    plain = login(bare_client, ADMIN["email"], ADMIN["password"])
    assert "Secure" not in plain.headers["Set-Cookie"]
    bare_client.post("/api/auth/logout")

    secure = bare_client.post(
        "/api/auth/login",
        json={"email": ADMIN["email"], "password": ADMIN["password"]},
        headers={"X-Forwarded-Proto": "https"},
    )
    cookie = secure.headers["Set-Cookie"]
    assert "Secure" in cookie
    assert "HttpOnly" in cookie
    assert "SameSite=Lax" in cookie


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


def test_password_change_is_throttled(bare_client, monkeypatch):
    """Перебор текущего пароля через смену пароля тоже упирается в лимит."""
    monkeypatch.setattr(server, "PASSWORD_ATTEMPT_LIMIT", 3)
    register(bare_client, ADMIN)

    def change(current, new="new-questlog-pass"):
        return bare_client.post(
            "/api/auth/password",
            json={"current_password": current, "new_password": new},
        )

    for _ in range(3):
        assert change("wrong-password").status_code == 400
    blocked = change(ADMIN["password"])
    assert blocked.status_code == 429
    assert "Слишком много попыток смены пароля" in blocked.get_json()["error"]
    assert int(blocked.headers["Retry-After"]) > 0
    # Блокировка не выкидывает из приложения.
    assert bare_client.get("/api/boards").status_code == 200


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
    assert member.get("/api/admin/security-events").status_code == 403
    assert member.post("/api/admin/users", json={**MEMBER, "email": "x@example.com"}).status_code == 403
    assert member.post(f"/api/admin/users/{member_id}/approve").status_code == 403
    assert member.put(f"/api/admin/users/{member_id}", json={"role": "admin"}).status_code == 403
    assert member.delete(f"/api/admin/users/{member_id}").status_code == 403
    board_id = bare_client.get("/api/boards").get_json()[0]["id"]
    own_board = member.post("/api/boards", json={"name": "Моя доска"})
    assert own_board.status_code == 201
    assert own_board.get_json()["can_manage"] is True
    assert member.put(
        f"/api/boards/{board_id}", json={"name": "Новое название"}
    ).status_code == 403
    restore = member.post(
        "/api/backups/restore",
        data={"file": (io.BytesIO(b"PK\x03\x04broken"), "backup.zip")},
        content_type="multipart/form-data",
    )
    assert restore.status_code == 403
    # Обычная работа участнику доступна.
    assert member.get("/api/boards").status_code == 200


def test_superadmin_resets_password_and_revokes_sessions(bare_client):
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


def test_last_superadmin_cannot_be_demoted_deactivated_or_deleted(client, admin_id):
    assert client.put(f"/api/admin/users/{admin_id}", json={"role": "member"}).status_code == 400
    assert client.put(f"/api/admin/users/{admin_id}", json={"is_active": False}).status_code == 400
    assert client.delete(f"/api/admin/users/{admin_id}").status_code == 400


def test_pending_account_cannot_be_promoted_to_superadmin(bare_client):
    register(bare_client, ADMIN)
    register(bare_client, MEMBER)
    pending = next(
        u
        for u in bare_client.get("/api/admin/users").get_json()
        if u["email"] == MEMBER["email"]
    )
    response = bare_client.put(
        f"/api/admin/users/{pending['id']}", json={"role": "superadmin"}
    )
    assert response.status_code == 400
    assert bare_client.post(
        "/api/admin/users",
        json={**MEMBER, "email": "second-superadmin@example.com", "role": "superadmin"},
    ).status_code == 400

    admin_id = bare_client.get("/api/auth/status").get_json()["user"]["id"]
    with server.app.app_context():
        db = server.get_db()
        assert server._other_active_superadmins(db, admin_id) == 0
        assert db.execute(
            "SELECT role FROM users WHERE id=?", (pending["id"],)
        ).fetchone()["role"] == "member"
        assert db.execute(
            "SELECT COUNT(*) FROM users WHERE role='superadmin'"
        ).fetchone()[0] == 1


def test_second_admin_allows_demoting_another_admin(client, make_user):
    second = make_user("Второй", role="admin")
    assert (
        client.put(
            f"/api/admin/users/{second['id']}", json={"role": "member"}
        ).status_code
        == 200
    )


def test_superadmin_cannot_change_own_role(client, admin_id, make_user):
    make_user("Второй", role="admin")

    role = client.put(f"/api/admin/users/{admin_id}", json={"role": "member"})
    assert role.status_code == 400
    assert "свою роль" in role.get_json()["error"]

    me = next(
        user for user in client.get("/api/admin/users").get_json() if user["id"] == admin_id
    )
    assert me["role"] == "superadmin"


def test_superadmin_cannot_reset_own_password_via_admin_api(
    client, admin_id, make_user
):
    make_user("Второй", role="admin")

    password = client.post(
        f"/api/admin/users/{admin_id}/password",
        json={"password": "new-questlog-pass"},
    )
    assert password.status_code == 400
    assert "Сменить пароль" in password.get_json()["error"]
    # Неудачный сброс не должен закрывать сессию или менять пароль.
    assert client.get("/api/boards").status_code == 200
    fresh = server.app.test_client()
    assert login(fresh, ADMIN["email"], ADMIN["password"]).status_code == 200, (
        "старый пароль должен остаться рабочим"
    )
    assert login(fresh, ADMIN["email"], "new-questlog-pass").status_code == 401, (
        "новый пароль не должен работать"
    )


def test_superadmin_cannot_deactivate_or_delete_self(client, admin_id, make_user):
    make_user("Второй", role="admin")

    deactivate = client.put(f"/api/admin/users/{admin_id}", json={"is_active": False})
    assert deactivate.status_code == 400
    assert "свою" in deactivate.get_json()["error"]

    delete = client.delete(f"/api/admin/users/{admin_id}")
    assert delete.status_code == 400
    assert "свою" in delete.get_json()["error"]

    me = next(
        user for user in client.get("/api/admin/users").get_json() if user["id"] == admin_id
    )
    assert me["is_active"] is True


def test_superadmin_promotes_member_and_changes_name(client, make_user):
    member = make_user("Мария")
    updated = client.put(
        f"/api/admin/users/{member['id']}", json={"role": "admin", "name": "Мария П."}
    )
    assert updated.status_code == 200
    assert updated.get_json()["role"] == "admin"
    assert updated.get_json()["name"] == "Мария П."
    promoted = client.put(
        f"/api/admin/users/{member['id']}", json={"role": "superadmin"}
    )
    assert promoted.status_code == 400
    assert "нельзя назначить" in promoted.get_json()["error"].lower()
    assert next(
        user for user in client.get("/api/admin/users").get_json()
        if user["id"] == member["id"]
    )["role"] == "admin"
    assert client.put(f"/api/admin/users/{member['id']}", json={"role": "owner"}).status_code == 400
    assert client.put("/api/admin/users/999999", json={"role": "member"}).status_code == 404


def test_superadmin_transfer_requires_password_and_revokes_target_sessions(
    client, make_user, admin_id
):
    target = make_user("Новый Супер админ")
    target_client = server.app.test_client()
    assert login(target_client, target["email"], MEMBER["password"]).status_code == 200

    rejected = client.post(
        "/api/admin/superadmin/transfer",
        json={"target_user_id": target["id"], "current_password": "wrong-password"},
    )
    assert rejected.status_code == 403
    assert client.get("/api/auth/status").get_json()["user"]["role"] == "superadmin"

    transferred = client.post(
        "/api/admin/superadmin/transfer",
        json={
            "target_user_id": target["id"],
            "current_password": ADMIN["password"],
        },
    )
    assert transferred.status_code == 200
    assert client.get("/api/auth/status").get_json()["user"]["role"] == "admin"
    assert client.get("/api/admin/users").status_code == 403
    assert target_client.get("/api/boards").status_code == 401

    new_superadmin = server.app.test_client()
    assert login(new_superadmin, target["email"], MEMBER["password"]).status_code == 200
    assert new_superadmin.get("/api/auth/status").get_json()["user"]["role"] == "superadmin"
    assert new_superadmin.get("/api/admin/users").status_code == 200
    events = new_superadmin.get("/api/admin/security-events")
    assert events.status_code == 200
    assert events.get_json()[0]["kind"] == "superadmin_transferred"
    with server.app.app_context():
        db = server.get_db()
        assert db.execute(
            "SELECT COUNT(*) FROM users WHERE role='superadmin'"
        ).fetchone()[0] == 1
        event = db.execute(
            """SELECT actor_user_id, target_user_id, kind FROM security_events
               ORDER BY id DESC LIMIT 1"""
        ).fetchone()
        assert (event["actor_user_id"], event["target_user_id"], event["kind"]) == (
            admin_id,
            target["id"],
            "superadmin_transferred",
        )


def test_superadmin_transfer_rejects_pending_and_inactive_accounts(client, make_user):
    pending_client = server.app.test_client()
    pending_account = {
        "name": "Ожидающий",
        "email": "pending-transfer@example.com",
        "password": MEMBER["password"],
    }
    assert register(pending_client, pending_account).status_code == 202
    pending = next(
        user for user in client.get("/api/admin/users").get_json()
        if user["email"] == pending_account["email"]
    )
    inactive = make_user("Отключённый")
    assert client.put(
        f"/api/admin/users/{inactive['id']}", json={"is_active": False}
    ).status_code == 200
    with server.app.app_context():
        db = server.get_db()
        legacy_id = server._insert_user(
            db, "Без пароля", None, "", "member", approved=True
        )
        db.commit()
        legacy = db.execute(
            "SELECT id FROM users WHERE id=?", (legacy_id,)
        ).fetchone()

    for target in (pending, inactive, legacy):
        response = client.post(
            "/api/admin/superadmin/transfer",
            json={
                "target_user_id": target["id"],
                "current_password": ADMIN["password"],
            },
        )
        assert response.status_code == 400
    assert client.get("/api/auth/status").get_json()["user"]["role"] == "superadmin"
    assert client.get("/api/admin/users").status_code == 200


def test_member_cannot_change_public_link(client, board, make_user):
    """Публичную ссылку, раскрывающую данные, может менять только суперадмин."""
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


def test_admin_cannot_manage_access_or_public_sharing(client, board, make_user):
    board_id, _ = board
    admin_account = make_user("Администратор проекта", role="admin")
    admin = server.app.test_client()
    assert login(admin, admin_account["email"], ADMIN["password"]).status_code == 200

    assert admin.get("/api/admin/users").status_code == 403
    assert admin.post("/api/backups").status_code == 403
    assert admin.put(
        f"/api/boards/{board_id}/sharing", json={"is_public": True}
    ).status_code == 200
    created_board = admin.post("/api/boards", json={"name": "Доска команды"})
    assert created_board.status_code == 201
    assert admin.put(
        f"/api/boards/{board_id}", json={"name": "Переименованный проект"}
    ).status_code == 200
    assert admin.post(f"/api/boards/{board_id}/invites", json={}).status_code == 201
    assert admin.delete(f"/api/boards/{board_id}/invites").status_code == 200
    assert admin.put(
        f"/api/boards/{board_id}/archive", json={"archived": True}
    ).status_code == 200


def test_existing_admin_migration_promotes_oldest_active_admin(client, make_user, admin_id):
    later_admin = make_user("Второй администратор", role="admin")
    with server.app.app_context():
        db = server.get_db()
        db.execute(
            "UPDATE users SET role='admin' WHERE id=?",
            (admin_id,),
        )
        server.migrate_db(db)
        roles = db.execute(
            "SELECT id, role FROM users WHERE id IN (?, ?)",
            (admin_id, later_admin["id"]),
        ).fetchall()

    assert [(row["id"], row["role"]) for row in roles] == [
        (admin_id, "superadmin"),
        (later_admin["id"], "admin"),
    ]


def test_migration_keeps_only_one_active_superadmin(client, make_user, admin_id):
    second_admin = make_user("Второй супер админ", role="admin")
    with server.app.app_context():
        db = server.get_db()
        db.execute("DROP INDEX idx_users_single_superadmin")
        db.execute(
            "UPDATE users SET role='superadmin' WHERE id=?",
            (second_admin["id"],),
        )
        server.migrate_db(db)
        roles = db.execute(
            "SELECT id, role FROM users WHERE id IN (?, ?) ORDER BY id",
            (admin_id, second_admin["id"]),
        ).fetchall()
        index = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_users_single_superadmin'"
        ).fetchone()

    assert [(row["id"], row["role"]) for row in roles] == [
        (admin_id, "superadmin"),
        (second_admin["id"], "admin"),
    ]
    assert index is not None


def test_public_project_docs_stay_open_without_login(client, board):
    board_id, _ = board
    token = client.put(
        f"/api/boards/{board_id}/sharing", json={"is_public": True}
    ).get_json()["public_token"]
    guest = server.app.test_client()
    assert guest.get(f"/public/docs/{token}").status_code == 200
