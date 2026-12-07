// ==========================================================
// «Мои сроки» — сводка по всем доскам.
//
// Показывает только задачи, назначенные текущему пользователю:
// просроченные, на сегодня и на следующие семь дней. Внутри
// каждой группы задачи сгруппированы по проекту. Список берём
// из одного endpoint /api/my-day: состояние каждой доски целиком
// этому экрану не нужно, он показывает только задачи со сроком.
// ==========================================================

import { API } from "../core/api.js";
import { PRIORITY_LABEL, PRIORITY_ORDER } from "../core/config.js";
import { byId, escapeHtml } from "../core/dom.js";
import { formatDate, daysUntil } from "../core/format.js";
import { ICONS } from "../core/icons.js";
import { isModalOpen } from "../core/modal.js";
import { showToast } from "../core/toast.js";
import { currentBoardId } from "../domain/store.js";
import { loadState } from "../domain/state-loader.js";
import { switchBoard } from "./boards.js";
import { closePicker, openDatePicker } from "./date-picker.js";
import { openTaskModal } from "./task-modal.js";

const SECTIONS = [
  { key: "overdue", title: "Просрочено", empty: "Просроченных задач нет." },
  { key: "today", title: "Сегодня", empty: "На сегодня задач нет." },
  { key: "week", title: "Следующие 7 дней", empty: "На ближайшие дни задач нет." },
];

let myDayOpen = false;
let returnFocus = null;
let requestId = 0;
// Куда вернуть фокус после перерисовки: панель обновляется после
// «Закрыть» и «Срок», и без этого фокус падал на <body> — разобрать
// несколько задач подряд клавиатурой было нельзя.
let pendingFocus = null;

function close() {
  if (!myDayOpen) return;
  myDayOpen = false;
  requestId += 1;
  const panel = byId("my-day-panel");
  panel.classList.remove("open");
  panel.setAttribute("aria-hidden", "true");
  panel.inert = true;
  byId("my-day-toggle-btn").setAttribute("aria-expanded", "false");
  const overlay = byId("my-day-overlay");
  overlay.classList.remove("open");
  overlay.classList.add("hidden");
  closePicker();
  pendingFocus = null;
  if (returnFocus && returnFocus.isConnected) returnFocus.focus();
  returnFocus = null;
}

function open() {
  if (myDayOpen) return;
  myDayOpen = true;
  requestId += 1;
  returnFocus = document.activeElement;
  const panel = byId("my-day-panel");
  pendingFocus = null;
  panel.inert = false;
  panel.setAttribute("aria-hidden", "false");
  panel.classList.add("open");
  byId("my-day-toggle-btn").setAttribute("aria-expanded", "true");
  const overlay = byId("my-day-overlay");
  overlay.classList.remove("hidden");
  overlay.classList.add("open");
  byId("my-day-close-btn").focus();
  load();
}

function trapFocus(event) {
  if (!myDayOpen || event.key !== "Tab" || isModalOpen()) return;
  const panel = byId("my-day-panel");
  const focusable = [...panel.querySelectorAll(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((element) => element.getClientRects().length > 0);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
    event.preventDefault();
    first.focus();
  }
}

function setStatus(text) {
  const status = byId("my-day-status");
  status.textContent = text || "";
  status.hidden = !text;
}

async function fetchTasks() {
  const data = await API.get("/api/my-day");
  return data.tasks;
}

export function sectionFor(dueDate) {
  const left = daysUntil(dueDate);
  if (left === null) return null;
  if (left < 0) return "overdue";
  if (left === 0) return "today";
  if (left <= 7) return "week";
  return null;
}

function groupedByBoard(tasks) {
  const groups = new Map();
  tasks.forEach((task) => {
    if (!groups.has(task.board_id)) {
      groups.set(task.board_id, { board_id: task.board_id, board_name: task.board_name, tasks: [] });
    }
    groups.get(task.board_id).tasks.push(task);
  });
  return [...groups.values()];
}

function compareTasks(a, b) {
  const byDate = a.due_date.localeCompare(b.due_date);
  if (byDate) return byDate;
  const pa = PRIORITY_ORDER.indexOf(a.priority);
  const pb = PRIORITY_ORDER.indexOf(b.priority);
  return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
}

function dueLabel(task) {
  return formatDate(task.due_date);
}

function dayUnit(days) {
  const lastTwo = days % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return "дней";
  const last = days % 10;
  if (last === 1) return "день";
  if (last >= 2 && last <= 4) return "дня";
  return "дней";
}

function ageLabel(task, section) {
  if (section !== "overdue") return "";
  const days = -daysUntil(task.due_date);
  return `${days} ${dayUnit(days)}`;
}

function actionButton(label, icon, title, action, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "my-day-task-action";
  button.dataset.action = action;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.innerHTML = `${icon}<span class="my-day-task-action-label">${label}</span>`;
  button.addEventListener("click", onClick);
  return button;
}

// Панель не обновляет доску под собой: после быстрого действия
// перезагружаем и её, иначе закрытая задача остаётся на старом месте.
async function refreshBoard(task) {
  if (task.board_id === currentBoardId) await loadState();
}

// Запоминаем задачу и порядок строк на момент действия: после
// перерисовки ищем ту же кнопку, а если задача ушла из списка —
// следующую строку, чтобы клавиатурой можно было работать дальше.
function rememberFocus(task, action) {
  const ids = [...byId("my-day-content").querySelectorAll(".my-day-task")]
    .map((row) => Number(row.dataset.taskId));
  const index = ids.indexOf(task.id);
  return {
    taskId: task.id,
    action,
    following: index >= 0 ? ids.slice(index + 1) : ids,
    preceding: index >= 0 ? ids.slice(0, index).reverse() : [],
  };
}

// Отмена быстрых действий из тоста: пока он висит, задача
// возвращается в исходную колонку или к прежнему сроку.
async function undoClose(task, recurringTaskId) {
  try {
    await API.post(`/api/tasks/${task.id}/move`, {
      column_id: task.column_id,
      position: 0,
    });
    if (recurringTaskId) {
      // Закрытие повторяющейся задачи создало следующую — отмена
      // не должна оставлять лишнюю копию.
      try {
        await API.del(`/api/tasks/${recurringTaskId}`);
      } catch (error) {
        console.error(
          "[QuestLog] Не удалось удалить следующую повторяющуюся задачу:",
          error,
        );
      }
    }
    await refreshBoard(task);
    await load();
    showToast("Задача возвращена");
  } catch (error) {
    showToast(`Не удалось вернуть задачу: ${error.message || error}`);
  }
}

async function undoDueDate(task) {
  try {
    await API.put(`/api/tasks/${task.id}`, { due_date: task.due_date || "" });
    await refreshBoard(task);
    await load();
    showToast("Срок возвращён");
  } catch (error) {
    showToast(`Не удалось вернуть срок: ${error.message || error}`);
  }
}

function restoreFocus() {
  const pending = pendingFocus;
  pendingFocus = null;
  if (!myDayOpen || !pending) return;
  const rowFor = (id) => document.querySelector(
    `#my-day-content .my-day-task[data-task-id="${id}"]`,
  );
  const buttonFor = (row, action) => row && row.querySelector(
    `.my-day-task-action[data-action="${action}"]`,
  );
  let target = buttonFor(rowFor(pending.taskId), pending.action);
  for (const id of [...pending.following, ...pending.preceding]) {
    if (target) break;
    const row = rowFor(id);
    target = buttonFor(row, pending.action) ||
      (row && (row.querySelector(".my-day-task-action") ||
        row.querySelector(".my-day-task-open")));
  }
  (target || byId("my-day-close-btn")).focus();
}

function closeAction(task) {
  const button = actionButton(
    "Закрыть",
    ICONS.check,
    `Закрыть задачу «${task.title}»`,
    "close",
    async () => {
      pendingFocus = rememberFocus(task, "close");
      button.disabled = true;
      try {
        const result = await API.post(`/api/tasks/${task.id}/move`, {
          column_id: task.done_column_id,
          position: 9999,
        });
        const recurringTaskId = result && result.recurring_task_id;
        await refreshBoard(task);
        await load();
        showToast(
          recurringTaskId ? "Задача закрыта, создана следующая" : "Задача закрыта",
          {
            actionLabel: "Отменить",
            onAction: () => undoClose(task, recurringTaskId),
          },
        );
        restoreFocus();
      } catch (error) {
        showToast(`Не удалось закрыть задачу: ${error.message || error}`);
        button.disabled = false;
        restoreFocus();
      }
    },
  );
  return button;
}

function dateAction(task) {
  const field = document.createElement("div");
  field.className = "my-day-task-date dp-field";

  // Невидимый input — только якорь для того же календаря, что в карточке
  // задачи: второй выбор даты в приложении не нужен.
  const input = document.createElement("input");
  input.type = "text";
  input.className = "my-day-task-date-input";
  input.value = task.due_date || "";
  input.readOnly = true;
  input.tabIndex = -1;
  input.setAttribute("aria-hidden", "true");
  field.appendChild(input);

  const button = actionButton(
    "Срок",
    ICONS.calendar,
    `Перенести срок задачи «${task.title}»`,
    "date",
    () => {
      closePicker();
      openDatePicker(input);
    },
  );
  input.addEventListener("change", async () => {
    const next = input.value;
    if (!next || next === task.due_date) return;
    pendingFocus = rememberFocus(task, "date");
    button.disabled = true;
    try {
      await API.put(`/api/tasks/${task.id}`, { due_date: next });
      await refreshBoard(task);
      await load();
      showToast(`Срок перенесён на ${formatDate(next)}`, {
        actionLabel: "Отменить",
        onAction: () => undoDueDate(task),
      });
      restoreFocus();
    } catch (error) {
      input.value = task.due_date || "";
      button.disabled = false;
      showToast(`Не удалось перенести срок: ${error.message || error}`);
      restoreFocus();
    }
  });
  field.appendChild(button);
  return field;
}

function renderTask(task, section) {
  const priority = PRIORITY_ORDER.includes(task.priority) ? task.priority : "normal";
  const priorityLabel = PRIORITY_LABEL[priority];
  // Приоритет — тот же текстовый штамп, что на карточке доски.
  // Безымянный цветной квадрат читался как статус и был непонятен.
  const priorityStamp = priority === "normal" ? "" :
    `<span class="card-stamp card-stamp--${priority} card-stamp--static" aria-hidden="true">${escapeHtml(priorityLabel)}</span>`;
  const age = ageLabel(task, section);
  const dueClass = section === "overdue" ? " overdue" :
    section === "today" ? " due-soon" : "";

  const row = document.createElement("div");
  row.className = "my-day-task";
  row.dataset.taskId = String(task.id);

  const open = document.createElement("button");
  open.type = "button";
  open.className = "my-day-task-open";
  open.innerHTML = `
    <span class="my-day-task-main">
      <span class="my-day-task-title">${escapeHtml(task.title)}</span>
      <span class="my-day-task-meta">
        <span class="my-day-task-context">${priorityStamp ? `${priorityStamp} · ` : ""}${escapeHtml(task.column_name)}</span>
        <span class="my-day-task-due-group">
          <span class="card-due${dueClass}"><span class="card-due-label">Срок:</span> <span class="card-due-value">${escapeHtml(dueLabel(task))}</span></span>
          ${age ? `<span class="my-day-task-age">Просрочено: ${escapeHtml(age)}</span>` : ""}
        </span>
      </span>
    </span>
  `;
  open.addEventListener("click", async () => {
    close();
    try {
      await switchBoard(task.board_id);
      await openTaskModal(task.id);
    } catch (error) {
      showToast(`Не удалось открыть задачу: ${error.message || error}`);
    }
  });
  row.appendChild(open);

  const actions = document.createElement("div");
  actions.className = "my-day-task-actions";
  if (task.done_column_id) actions.appendChild(closeAction(task));
  actions.appendChild(dateAction(task));
  row.appendChild(actions);
  return row;
}

function renderSection(definition, tasks) {
  const section = document.createElement("section");
  section.className = `my-day-section my-day-section-${definition.key}`;

  const head = document.createElement("div");
  head.className = "my-day-section-head";
  head.innerHTML = `<h4>${definition.title}</h4><span class="my-day-section-count">${tasks.length}</span>`;
  section.appendChild(head);

  if (!tasks.length) {
    const empty = document.createElement("p");
    empty.className = "my-day-empty";
    empty.textContent = definition.empty;
    section.appendChild(empty);
    return section;
  }

  groupedByBoard(tasks.sort(compareTasks)).forEach((group) => {
    const block = document.createElement("div");
    block.className = "my-day-project";

    const groupHead = document.createElement("div");
    groupHead.className = "my-day-project-head";
    groupHead.innerHTML = `<span>${escapeHtml(group.board_name)}</span><span>${group.tasks.length}</span>`;
    block.appendChild(groupHead);

    const list = document.createElement("div");
    list.className = "my-day-list";
    group.tasks.forEach((task) => list.appendChild(renderTask(task, definition.key)));
    block.appendChild(list);
    section.appendChild(block);
  });

  return section;
}

export function renderMyDay(tasks) {
  const buckets = { overdue: [], today: [], week: [] };
  tasks.forEach((task) => {
    const section = sectionFor(task.due_date);
    if (section) buckets[section].push(task);
  });

  const summary = byId("my-day-sub");
  summary.replaceChildren();
  [
    ["Просрочено:", buckets.overdue.length, "overdue"],
    ["Сегодня:", buckets.today.length, "today"],
    ["На неделю:", buckets.week.length, "week"],
  ].forEach(([label, count, key]) => {
    const item = document.createElement("span");
    item.className = `my-day-summary-item my-day-summary-${key}`;
    item.append(`${label} `);
    const value = document.createElement("strong");
    value.textContent = String(count);
    item.appendChild(value);
    summary.appendChild(item);
  });

  const content = byId("my-day-content");
  content.innerHTML = "";
  SECTIONS.forEach((definition) => {
    content.appendChild(renderSection(definition, buckets[definition.key]));
  });
}

async function load() {
  const currentRequest = requestId;
  closePicker();
  setStatus("Загружаем задачи…");
  byId("my-day-content").innerHTML = "";
  try {
    const tasks = await fetchTasks();
    if (!myDayOpen || currentRequest !== requestId) return;
    renderMyDay(tasks);
    setStatus("");
  } catch (error) {
    if (!myDayOpen || currentRequest !== requestId) return;
    setStatus(`Не удалось загрузить задачи: ${error.message || error}`);
  }
}

export function bindMyDay() {
  byId("my-day-toggle-btn").addEventListener("click", () => {
    if (myDayOpen) close();
    else open();
  });
  byId("my-day-close-btn").addEventListener("click", close);
  byId("my-day-overlay").addEventListener("click", close);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && myDayOpen && !isModalOpen()) close();
    trapFocus(event);
  });
}
