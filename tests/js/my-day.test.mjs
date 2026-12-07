// Проверки «Моих сроков» без реальной базы: только синтетические задачи.
// Отбор задач по исполнителю, done-колонке и сроку делает /api/my-day,
// здесь — разделы, пустые группы и группировка по проекту.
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

const { sectionFor, renderMyDay, bindMyDay } = await import(
  "../../static/js/ui/my-day.js"
);

const TODAY = new Date();
TODAY.setHours(0, 0, 0, 0);

function dateKey(offset) {
  const date = new Date(TODAY);
  date.setDate(date.getDate() + offset);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function task(fields = {}) {
  return {
    id: 1,
    title: "Проверить сценарий",
    due_date: dateKey(0),
    priority: "normal",
    board_id: 10,
    board_name: "Alpha",
    column_name: "QA",
    assignee_id: 1,
    ...fields,
  };
}

function setupDom() {
  document.body.innerHTML = `
    <p id="my-day-sub"></p>
    <div id="my-day-content"></div>
  `;
}

function sections() {
  return [...document.querySelectorAll(".my-day-section")];
}

function groups(section) {
  return [...section.querySelectorAll(".my-day-project-head")].map((head) => {
    const [name, count] = head.querySelectorAll("span");
    return [name.textContent, count.textContent];
  });
}

test("границы: вчера, сегодня, +7 входят; +8 — нет", () => {
  assert.equal(sectionFor(dateKey(-1)), "overdue");
  assert.equal(sectionFor(dateKey(0)), "today");
  assert.equal(sectionFor(dateKey(7)), "week");
  assert.equal(sectionFor(dateKey(8)), null);
});

test("пустые разделы отображаются с нулями и подсказками", () => {
  setupDom();
  renderMyDay([]);

  const rendered = sections();
  assert.equal(rendered.length, 3);
  assert.deepEqual(
    rendered.map((section) => section.querySelector("h4").textContent),
    ["Просрочено", "Сегодня", "Следующие 7 дней"],
  );
  assert.deepEqual(
    rendered.map((section) => section.querySelector(".my-day-section-count").textContent),
    ["0", "0", "0"],
  );
  assert.deepEqual(
    rendered.map((section) => section.querySelector(".my-day-empty").textContent),
    [
      "Просроченных задач нет.",
      "На сегодня задач нет.",
      "На ближайшие дни задач нет.",
    ],
  );
  assert.equal(rendered.every((section) => !section.querySelector(".my-day-project")), true);
  assert.deepEqual(
    [...document.querySelectorAll("#my-day-sub .my-day-summary-item")]
      .map((item) => item.textContent.trim()),
    ["Просрочено: 0", "Сегодня: 0", "На неделю: 0"],
  );
});

test("в разделе «Сегодня» срок показывает конкретную дату", () => {
  setupDom();
  renderMyDay([task({ due_date: dateKey(0) })]);

  const today = sections()[1];
  assert.equal(today.querySelector("h4").textContent, "Сегодня");
  const due = today.querySelector(".card-due");
  const expected = new Date(dateKey(0)).toLocaleDateString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
  });
  assert.equal(due.textContent, `Срок: ${expected}`);
  assert.equal(due.textContent.includes("сегодня"), false);
  assert.equal(due.querySelector(".card-due-value").textContent, expected);
});

test("в задаче есть быстрые действия: закрыть и перенести срок", () => {
  setupDom();
  renderMyDay([task({ done_column_id: 99 })]);

  const row = document.querySelector(".my-day-task");
  assert.ok(row);
  assert.equal(row.querySelector(".my-day-task-open").tagName, "BUTTON");
  assert.equal(row.querySelector("button button"), null, "кнопки не вложены друг в друга");

  const actions = [...row.querySelectorAll(".my-day-task-action")];
  assert.deepEqual(
    actions.map((button) => button.textContent.trim()),
    ["Закрыть", "Срок"],
  );
  assert.equal(actions[0].title, "Закрыть задачу «Проверить сценарий»");
  assert.equal(actions[1].title, "Перенести срок задачи «Проверить сценарий»");
  assert.equal(
    row.querySelector(".my-day-task-date-input").value,
    dateKey(0),
  );
});

test("без завершающей колонки закрытие не показывается", () => {
  setupDom();
  renderMyDay([task({ done_column_id: null })]);

  const actions = [...document.querySelectorAll(".my-day-task-action")];
  assert.deepEqual(actions.map((button) => button.textContent.trim()), ["Срок"]);
});


test("срок выделен в просроченной задаче", () => {
  setupDom();
  renderMyDay([task({ due_date: dateKey(-1) })]);

  const due = document.querySelector(".my-day-task-meta .card-due.overdue");
  assert.ok(due);
  assert.equal(due.className, "card-due overdue");
  assert.equal(document.querySelector(".card-due-date"), null);
  assert.match(due.textContent, /^Срок: /);
  assert.equal(due.querySelector(".card-due-label").textContent, "Срок:");
  const dueGroup = document.querySelector(".my-day-task-due-group");
  assert.ok(dueGroup.contains(due));
  assert.equal(
    dueGroup.querySelector(".my-day-task-age").textContent,
    "Просрочено: 1 день",
  );
});

test("давность просрочки использует правильную форму слова «день»", () => {
  for (const [days, expectedUnit] of [
    [2, "дня"],
    [5, "дней"],
    [11, "дней"],
    [21, "день"],
  ]) {
    setupDom();
    renderMyDay([task({ due_date: dateKey(-days) })]);
    assert.equal(
      document.querySelector(".my-day-task-age").textContent,
      `Просрочено: ${days} ${expectedUnit}`,
    );
  }
});


test("задачи группируются по проекту внутри своего раздела", () => {
  setupDom();
  const future = task({
    id: 6,
    board_id: 60,
    board_name: "Future",
    due_date: dateKey(8),
  });
  renderMyDay([
    task({ id: 1, board_id: 10, board_name: "Alpha", due_date: dateKey(-1) }),
    task({
      id: 2,
      board_id: 10,
      board_name: "Alpha",
      due_date: dateKey(-1),
      priority: "high",
    }),
    task({ id: 3, board_id: 20, board_name: "Beta", due_date: dateKey(-1) }),
    task({ id: 4, board_id: 30, board_name: "Gamma", due_date: dateKey(0) }),
    task({ id: 5, board_id: 40, board_name: "Delta", due_date: dateKey(7) }),
    future,
  ]);

  const rendered = sections();
  assert.deepEqual(groups(rendered[0]), [["Alpha", "2"], ["Beta", "1"]]);
  assert.deepEqual(groups(rendered[1]), [["Gamma", "1"]]);
  assert.deepEqual(groups(rendered[2]), [["Delta", "1"]]);
  assert.deepEqual(
    [...document.querySelectorAll("#my-day-sub .my-day-summary-item")]
      .map((item) => item.textContent.trim()),
    ["Просрочено: 3", "Сегодня: 1", "На неделю: 1"],
  );
  assert.equal(
    document.getElementById("my-day-content").textContent.includes("Future"),
    false,
  );
});

async function openPanel(responses) {
  localStorage.setItem("tb_board_id", "99");
  document.body.innerHTML = `
    <button id="my-day-toggle-btn" aria-expanded="false"></button>
    <div id="my-day-overlay" class="hidden"></div>
    <div id="my-day-panel" aria-hidden="true">
      <button id="my-day-close-btn"></button>
      <p id="my-day-sub"></p>
      <p id="my-day-status" hidden></p>
      <div id="my-day-content"></div>
    </div>
    <div id="toast" class="hidden"></div>
  `;
  let call = 0;
  globalThis.fetchCalls = [];
  globalThis.fetch = async (url, options) => {
    globalThis.fetchCalls.push({ url, options });
    let payload = {};
    if (url === "/api/my-day") {
      const index = Math.min(call, responses.length - 1);
      payload = { tasks: responses[index] };
      call += 1;
    } else if (options && options.method === "POST" && url.endsWith("/move")) {
      // Закрытие в тесте считается повторяющимся: отмена должна
      // убрать созданную следующую задачу.
      payload = { recurring_task_id: 77 };
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify(payload),
    };
  };
  bindMyDay();
  const toggle = document.getElementById("my-day-toggle-btn");
  toggle.click();
  const panel = document.getElementById("my-day-panel");
  if (!panel.classList.contains("open")) {
    // Предыдущий тест мог оставить панель открытой: тогда первый клик
    // закрыл её, и нужен ещё один.
    toggle.click();
  }
  for (let i = 0; i < 20; i++) {
    if (document.querySelector(".my-day-task")) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function undoFromToast() {
  for (let i = 0; i < 30; i++) {
    const action = document.querySelector("#toast .toast-action");
    if (action) return action;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return null;
}

test("после «Закрыть» фокус остаётся на следующей задаче", async () => {
  const first = task({
    id: 1,
    done_column_id: 99,
    due_date: dateKey(-1),
    priority: "high",
  });
  const second = task({
    id: 2,
    done_column_id: 99,
    due_date: dateKey(0),
    priority: "normal",
  });
  await openPanel([[first, second], [second]]);

  const rows = [...document.querySelectorAll(".my-day-task")];
  assert.deepEqual(rows.map((row) => row.dataset.taskId), ["1", "2"]);

  const close = rows[0].querySelector('.my-day-task-action[data-action="close"]');
  assert.ok(close);
  close.focus();
  assert.equal(document.activeElement, close);
  close.click();
  for (let i = 0; i < 30; i++) {
    if (document.querySelectorAll(".my-day-task").length === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const focused = document.activeElement;
  assert.equal(focused.dataset.action, "close");
  assert.equal(focused.closest(".my-day-task").dataset.taskId, "2");

  document.getElementById("my-day-close-btn").click();
});

test("после «Срок» фокус возвращается на ту же задачу", async () => {
  const first = task({ id: 1, done_column_id: 99, due_date: dateKey(0) });
  const moved = task({ id: 1, done_column_id: 99, due_date: dateKey(1) });
  await openPanel([[first], [moved]]);

  const input = document.querySelector(".my-day-task-date-input");
  input.value = dateKey(1);
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  for (let i = 0; i < 30; i++) {
    const button = document.querySelector('.my-day-task-action[data-action="date"]');
    if (button === document.activeElement) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const focused = document.activeElement;
  assert.equal(focused.dataset.action, "date");
  assert.equal(focused.closest(".my-day-task").dataset.taskId, "1");
});

test("«Закрыть» можно отменить из тоста", async () => {
  const first = task({
    id: 1,
    column_id: 5,
    done_column_id: 99,
    due_date: dateKey(-1),
    priority: "high",
  });
  const second = task({
    id: 2,
    column_id: 5,
    done_column_id: 99,
    due_date: dateKey(0),
  });
  await openPanel([[first, second], [second], [first, second]]);

  document
    .querySelector('.my-day-task[data-task-id="1"] .my-day-task-action[data-action="close"]')
    .click();
  const undo = await undoFromToast();
  assert.ok(undo, "в тосте должна появиться отмена");
  assert.equal(undo.textContent, "Отменить");
  assert.equal(document.getElementById("toast").classList.contains("hidden"), false);

  undo.click();
  for (let i = 0; i < 40; i++) {
    if (
      document.querySelector('.my-day-task[data-task-id="1"]') &&
      !document.querySelector("#toast .toast-action")
    ) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const moves = globalThis.fetchCalls.filter(
    (call) => call.url === "/api/tasks/1/move",
  );
  assert.equal(moves.length, 2, "закрытие и отмена — два переноса");
  assert.equal(JSON.parse(moves[0].options.body).column_id, 99);
  assert.equal(JSON.parse(moves[1].options.body).column_id, 5, "задача не вернулась в исходную колонку");
  assert.ok(
    globalThis.fetchCalls.some(
      (call) => call.url === "/api/tasks/77" && call.options.method === "DELETE",
    ),
    "отмена закрытия должна убрать созданную следующую задачу",
  );
  assert.equal(document.querySelector("#toast .toast-action"), null);
  assert.equal(document.getElementById("toast").classList.contains("hidden"), false);
});

test("«Срок» можно отменить из тоста", async () => {
  const first = task({
    id: 1,
    column_id: 5,
    done_column_id: 99,
    due_date: dateKey(0),
  });
  const moved = task({
    id: 1,
    column_id: 5,
    done_column_id: 99,
    due_date: dateKey(1),
  });
  await openPanel([[first], [moved], [first]]);

  const input = document.querySelector(".my-day-task-date-input");
  input.value = dateKey(1);
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  const undo = await undoFromToast();
  assert.ok(undo, "в тосте должна появиться отмена");
  assert.equal(undo.textContent, "Отменить");

  undo.click();
  for (let i = 0; i < 40; i++) {
    if (!document.querySelector("#toast .toast-action")) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const puts = globalThis.fetchCalls.filter(
    (call) => call.url === "/api/tasks/1" && call.options.method === "PUT",
  );
  assert.equal(puts.length, 2, "перенос и отмена — две правки срока");
  assert.equal(JSON.parse(puts[0].options.body).due_date, dateKey(1));
  assert.equal(JSON.parse(puts[1].options.body).due_date, dateKey(0), "старый срок не вернулся");
  assert.equal(document.querySelector("#toast .toast-action"), null);
});
