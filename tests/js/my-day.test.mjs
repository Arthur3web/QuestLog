// Проверки «Моих сроков» без реальной базы: только синтетические задачи.
// Отбор задач по исполнителю, done-колонке и сроку делает /api/my-day,
// здесь — разделы, пустые группы, группировка по проекту и карточка задачи.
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

const { sectionFor, renderMyDay, refreshMyDayIndicator } = await import(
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

test("в задаче нет кнопок действий: вся строка открывает карточку", () => {
  setupDom();
  renderMyDay([task({ done_column_id: 99 })]);

  const row = document.querySelector(".my-day-task");
  assert.ok(row);
  assert.equal(row.querySelectorAll("button").length, 1);
  assert.equal(row.querySelector(".my-day-task-open").tagName, "BUTTON");
  assert.equal(row.querySelector(".my-day-task-action"), null);
  assert.equal(row.querySelector(".my-day-task-actions"), null);
  assert.equal(row.querySelector(".my-day-task-date-input"), null);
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

test("счётчик на кнопке считает просроченные и сегодняшние задачи", async () => {
  document.body.innerHTML = `
    <button id="my-day-toggle-btn" aria-label="Мои сроки">
      Мои сроки<span id="my-day-badge" hidden></span>
    </button>
  `;
  let tasks = [
    task({ id: 1, due_date: dateKey(-1) }),
    task({ id: 2, due_date: dateKey(0) }),
    task({ id: 3, due_date: dateKey(3) }),
  ];
  globalThis.fetch = async (url) => {
    if (url !== "/api/my-day") throw new Error(`unexpected ${url}`);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({ tasks }),
    };
  };

  await refreshMyDayIndicator();
  const badge = document.getElementById("my-day-badge");
  const button = document.getElementById("my-day-toggle-btn");
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "2");
  assert.equal(button.getAttribute("aria-label"), "Мои сроки: 2 требуют внимания");

  tasks = Array.from({ length: 21 }, (_, index) =>
    task({ id: index + 10, due_date: dateKey(-1) })
  );
  await refreshMyDayIndicator();
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "21");
  assert.equal(button.getAttribute("aria-label"), "Мои сроки: 21 требует внимания");

  tasks = [task({ id: 3, due_date: dateKey(3) })];
  await refreshMyDayIndicator();
  assert.equal(badge.hidden, true);
  assert.equal(button.getAttribute("aria-label"), "Мои сроки");
});

test("устаревший ответ счётчика не перезаписывает новый", async () => {
  document.body.innerHTML = `
    <button id="my-day-toggle-btn" aria-label="Мои сроки">
      Мои сроки<span id="my-day-badge" hidden></span>
    </button>
  `;
  const pending = [];
  globalThis.fetch = (url) => new Promise((resolve) => {
    pending.push({ url, resolve });
  });
  const reply = (index, tasks) => pending[index].resolve({
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => JSON.stringify({ tasks }),
  });

  const first = refreshMyDayIndicator();
  const second = refreshMyDayIndicator();
  assert.equal(pending.length, 2);
  reply(1, []);
  await second;
  reply(0, [task({ due_date: dateKey(-1) })]);
  await first;

  const badge = document.getElementById("my-day-badge");
  assert.equal(badge.hidden, true);
  assert.equal(document.getElementById("my-day-toggle-btn").getAttribute("aria-label"), "Мои сроки");
});
