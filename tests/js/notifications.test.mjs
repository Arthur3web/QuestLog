import assert from "node:assert/strict";
import { test } from "node:test";

if (!globalThis.localStorage) globalThis.localStorage = window.localStorage;

const { bindNotifications } = await import("../../static/js/ui/notifications.js");

function setupDom() {
  document.body.innerHTML = `
    <button id="notifications-btn" hidden aria-expanded="false">
      <span data-icon="bell"></span>
      <span id="notifications-badge" hidden></span>
    </button>
    <div id="notifications-panel" class="hidden">
      <section class="notifications-card">
        <strong id="notifications-title">Напоминания</strong>
        <button id="notifications-close" type="button">×</button>
        <p id="notifications-subtitle"></p>
        <div id="notifications-list"></div>
        <p id="notifications-empty" hidden></p>
      </section>
    </div>
  `;
}

function mockFetch(payload, { ok = true, status = 200 } = {}) {
  globalThis.fetch = async (url) => {
    if (url !== "/api/reminders") throw new Error(`unexpected ${url}`);
    return {
      ok,
      status,
      statusText: ok ? "OK" : "Not Found",
      text: async () => (ok ? JSON.stringify(payload) : ""),
    };
  };
}

const ITEMS = [
  {
    task_id: 1,
    board_id: 2,
    title: "Сдать отчёт",
    board_name: "Рабочая доска",
    kind: "due",
    detail: "срок сегодня",
  },
  {
    task_id: 3,
    board_id: 2,
    title: "Проверить сборку",
    board_name: "Рабочая доска",
    kind: "stale",
    detail: "без изменений 14 дн.",
  },
];

test("кнопка напоминаний скрыта, если маршрута нет в веб-версии", async () => {
  setupDom();
  mockFetch(null, { ok: false, status: 404 });

  const controller = bindNotifications({ autoPoll: false });
  await controller.refresh();

  assert.equal(document.getElementById("notifications-btn").hidden, true);
});

test("колокольчик открывает встроенный список и переходит к задаче", async () => {
  setupDom();
  mockFetch({ reminders: ITEMS });
  const opened = [];
  window.TaskBoard = {
    openTask: (taskId, boardId) => opened.push([taskId, boardId]),
  };

  const controller = bindNotifications({ autoPoll: false });
  await controller.refresh();

  const button = document.getElementById("notifications-btn");
  const panel = document.getElementById("notifications-panel");
  const badge = document.getElementById("notifications-badge");
  assert.equal(button.hidden, false);
  assert.equal(button.getAttribute("aria-label"), "Напоминания: 2");
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "2");
  assert.equal(document.getElementById("notifications-subtitle").textContent, "2 напоминания");

  const items = [...document.querySelectorAll(".notification-item")];
  assert.equal(items.length, 2);
  assert.match(items[0].textContent, /Срок/);
  assert.match(items[0].textContent, /Сдать отчёт/);
  assert.match(items[0].textContent, /Рабочая доска/);
  assert.match(items[0].textContent, /срок сегодня/);
  assert.match(items[1].textContent, /Без движения/);
  assert.equal(document.getElementById("notifications-empty").hidden, true);

  button.click();
  assert.equal(panel.classList.contains("hidden"), false);
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, items[0]);

  items[0].click();
  assert.deepEqual(opened, [[1, 2]]);
  assert.equal(panel.classList.contains("hidden"), true);
  assert.equal(button.getAttribute("aria-expanded"), "false");

  button.click();
  document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(panel.classList.contains("hidden"), true);
  assert.equal(document.activeElement, button);
});

test("пустой список показывает сообщение, а не счётчик", async () => {
  setupDom();
  mockFetch({ reminders: [] });

  const controller = bindNotifications({ autoPoll: false });
  await controller.refresh();

  const button = document.getElementById("notifications-btn");
  assert.equal(button.hidden, false);
  assert.equal(button.getAttribute("aria-label"), "Напоминания");
  assert.equal(document.getElementById("notifications-badge").hidden, true);
  assert.equal(document.getElementById("notifications-list").hidden, true);
  assert.equal(document.getElementById("notifications-empty").hidden, false);
});
