// Проверка подтверждения удаления комментария в модалке задачи:
// отмена не удаляет комментарий, подтверждение — удаляет и
// перезагружает комментарии и состояние доски.
import assert from "node:assert/strict";
import { test } from "node:test";

globalThis.localStorage = window.localStorage;
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
});

const BOARD_ID = 99;
localStorage.setItem("tb_board_id", String(BOARD_ID));

const store = await import("../../static/js/domain/store.js");
store.setCurrentBoardId(BOARD_ID);
store.setState({
  board_id: BOARD_ID,
  users: [{ id: 1, name: "Алиса" }],
  columns: [{ id: 1, name: "Todo", is_done_state: 0, tasks: [] }],
});

const { renderComments } = await import("../../static/js/ui/task-modal.js");

const TASK_ID = 42;
let comments = [
  { id: 7, user_id: 1, text: "Первый комментарий", created_at: "2026-12-01T10:00:00" },
  { id: 8, user_id: 1, text: "Второй комментарий", created_at: "2026-12-01T11:00:00" },
];
const fetchCalls = [];

function setupDom() {
  document.body.innerHTML = `
    <div id="tm-comments" class="comment-list"></div>
    <div id="board"></div>
    <span id="current-user-name"></span>
    <button id="manage-users-btn" hidden></button>
    <button id="backup-open-btn" hidden></button>
    <button id="change-password-btn" hidden></button>
    <button id="logout-btn" hidden></button>
    <div id="footer-logout-group" hidden></div>
    <span id="identity-label-desktop"></span>
    <span id="identity-label-mobile"></span>
    <div id="confirm-modal" class="modal-overlay hidden">
      <h3 id="confirm-title"></h3>
      <p id="confirm-text"></p>
      <button id="confirm-cancel" class="btn-secondary"></button>
      <button id="confirm-ok" class="btn-delete"></button>
    </div>
    <div id="toast" class="hidden"></div>
  `;
}

function mockFetch() {
  fetchCalls.length = 0;
  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({ url, options });
    if (url === `/api/tasks/${TASK_ID}`) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ id: TASK_ID, title: "Задача", comments }),
      };
    }
    if (url === "/api/comments/7" && options.method === "DELETE") {
      comments = comments.filter((item) => item.id !== 7);
      return {
        ok: true,
        status: 204,
        statusText: "No Content",
        text: async () => "",
      };
    }
    if (url.startsWith("/api/state")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({
          board_id: BOARD_ID,
          current_user: { id: 1, name: "Алиса", role: "admin" },
          users: [{ id: 1, name: "Алиса" }],
          columns: [{ id: 1, name: "Todo", is_done_state: 0, tasks: [] }],
        }),
      };
    }
    return {
      ok: false,
      status: 404,
      statusText: "Not Found",
      text: async () => JSON.stringify({ error: "not found" }),
    };
  };
}

async function tick(times = 20) {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test("отмена подтверждения не удаляет комментарий", async () => {
  setupDom();
  mockFetch();
  store.setOpenTask(TASK_ID, null);
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Алиса" }],
    columns: [{ id: 1, name: "Todo", is_done_state: 0, tasks: [] }],
  });
  comments = [
    { id: 7, user_id: 1, text: "Первый комментарий", created_at: "2026-12-01T10:00:00" },
    { id: 8, user_id: 1, text: "Второй комментарий", created_at: "2026-12-01T11:00:00" },
  ];

  renderComments(comments);
  assert.equal(document.querySelectorAll(".comment-item").length, 2);

  const removeButtons = [...document.querySelectorAll(".remove-btn")];
  assert.equal(removeButtons.length, 2);
  removeButtons[0].click();
  await tick();

  assert.equal(document.getElementById("confirm-modal").classList.contains("hidden"), false);
  document.getElementById("confirm-cancel").click();
  await tick();

  assert.equal(
    fetchCalls.some((call) => call.url === "/api/comments/7" && call.options?.method === "DELETE"),
    false,
    "отмена не должна отправлять DELETE",
  );
  assert.equal(document.querySelectorAll(".comment-item").length, 2, "комментарий должен остаться");
});

test("подтверждение удаляет комментарий и перезагружает комментарии и состояние", async () => {
  setupDom();
  mockFetch();
  store.setOpenTask(TASK_ID, null);
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Алиса" }],
    columns: [{ id: 1, name: "Todo", is_done_state: 0, tasks: [] }],
  });
  comments = [
    { id: 7, user_id: 1, text: "Первый комментарий", created_at: "2026-12-01T10:00:00" },
    { id: 8, user_id: 1, text: "Второй комментарий", created_at: "2026-12-01T11:00:00" },
  ];

  renderComments(comments);
  assert.equal(document.querySelectorAll(".comment-item").length, 2);

  const removeButtons = [...document.querySelectorAll(".remove-btn")];
  removeButtons[0].click();
  await tick();

  document.getElementById("confirm-ok").click();
  await tick(40);

  assert.ok(
    fetchCalls.some((call) => call.url === "/api/comments/7" && call.options?.method === "DELETE"),
    "должен отправиться DELETE",
  );
  assert.ok(
    fetchCalls.some((call) => call.url === `/api/tasks/${TASK_ID}`),
    "комментарии должны перезагрузиться",
  );
  assert.ok(
    fetchCalls.some((call) => call.url.startsWith("/api/state")),
    "состояние доски должно перезагрузиться",
  );
  assert.equal(document.querySelectorAll(".comment-item").length, 1, "удалённый комментарий должен исчезнуть");
});
