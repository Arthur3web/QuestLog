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
import { isModalOpen } from "../core/modal.js";
import { showToast } from "../core/toast.js";
import { onStateLoaded } from "../domain/state-loader.js";
import { switchBoard } from "./boards.js";
import { closePicker } from "./date-picker.js";
import { openTaskModal } from "./task-modal.js";

const SECTIONS = [
  { key: "overdue", title: "Просрочено", empty: "Просроченных задач нет." },
  { key: "today", title: "Сегодня", empty: "На сегодня задач нет." },
  { key: "week", title: "Следующие 7 дней", empty: "На ближайшие дни задач нет." },
];

let myDayOpen = false;
let returnFocus = null;
let requestId = 0;
let indicatorRequestId = 0;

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
  if (returnFocus && returnFocus.isConnected) returnFocus.focus();
  returnFocus = null;
}

function open() {
  if (myDayOpen) return;
  myDayOpen = true;
  requestId += 1;
  returnFocus = document.activeElement;
  const panel = byId("my-day-panel");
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

function attentionLabel(count) {
  const lastTwo = count % 100;
  const last = count % 10;
  const verb = last === 1 && lastTwo !== 11 ? "требует" : "требуют";
  return `${count} ${verb} внимания`;
}

function updateIndicator(tasks) {
  const badge = byId("my-day-badge");
  const button = byId("my-day-toggle-btn");
  if (!badge || !button) return;
  const count = tasks.filter((task) => {
    const section = sectionFor(task.due_date);
    return section === "overdue" || section === "today";
  }).length;
  badge.textContent = String(count);
  badge.hidden = count === 0;
  const label = count ? `Мои сроки: ${attentionLabel(count)}` : "Мои сроки";
  button.title = label;
  button.setAttribute("aria-label", label);
}

export async function refreshMyDayIndicator() {
  const currentRequest = ++indicatorRequestId;
  try {
    const tasks = await fetchTasks();
    if (currentRequest !== indicatorRequestId) return;
    updateIndicator(tasks);
  } catch (error) {
    // Индикатор не должен мешать работе, если /api/my-day недоступен.
  }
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

function renderTask(task, section) {
  const priority = PRIORITY_ORDER.includes(task.priority) ? task.priority : "normal";
  const priorityLabel = PRIORITY_LABEL[priority];
  // Приоритет — тот же текстовый штамп, что на карточке доски,
  // включая обычный: в «Мои сроки» он тоже должен быть виден.
  const priorityStamp =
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
        <span class="my-day-task-context">${priorityStamp} · ${escapeHtml(task.column_name)}</span>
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
    indicatorRequestId += 1;
    updateIndicator(tasks);
    setStatus("");
  } catch (error) {
    if (!myDayOpen || currentRequest !== requestId) return;
    setStatus(`Не удалось загрузить задачи: ${error.message || error}`);
  }
}

export function bindMyDay() {
  onStateLoaded(refreshMyDayIndicator);
  refreshMyDayIndicator();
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
