// ==========================================================
// Карточка задачи на доске + контекстное меню (ПКМ).
//
// Здесь только представление: как карточка и меню выглядят и
// какие элементы в них есть. Что происходит при выборе пункта —
// в context-menu-actions.js. Разделение не косметическое: раньше
// файл был один, и ошибка в одном действии валила весь граф
// модулей, оставляя пустую доску.
// ==========================================================

import { byId, escapeHtml, initials } from "../core/dom.js";
import { ICONS } from "../core/icons.js";
import { formatDate, isOverdue, isDueSoon, formatDuration, formatDurationShort } from "../core/format.js";
import { PRIORITY_LABEL } from "../core/config.js";
import { state, userById, findTaskById } from "../domain/store.js";
import { openTaskModal } from "./task-modal.js";
import * as actions from "./context-menu-actions.js";

let contextMenuTaskId = null;

// ------------------------------------------------------------
// Карточка
// ------------------------------------------------------------
export function renderCard(task, { draggable = true } = {}) {
  const card = document.createElement("div");
  card.className = "card";
  // На сенсорных экранах используем поле «Статус»: нативный drag мешает свайпу доски.
  card.draggable = draggable && window.matchMedia("(pointer: fine)").matches;
  card.setAttribute("role", "button");
  card.setAttribute("tabindex", "0");
  card.dataset.taskId = task.id;

  // Теги всегда резервируем место (даже пустое), чтобы карточки
  // были одинаковой высоты и доска выглядела ровнее.
  const tagsHtml = task.tags.length
    ? `<div class="card-tags">${task.tags.map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join("")}</div>`
    : `<div class="card-tags card-tags--empty" aria-hidden="true"></div>`;

  const assignee = userById(task.assignee_id);
  const assigneeHtml = assignee
    ? `<div class="avatar card-assignee" role="img" style="background:${assignee.color}" title="${escapeHtml(assignee.name)}" aria-label="Исполнитель: ${escapeHtml(assignee.name)}">${escapeHtml(initials(assignee.name))}</div>`
    : "";

  // Срок: просрочен — красный, сегодня/завтра — жёлтый, иначе нейтральный.
  // Для завершённых задач (колонка is_done_state) срок больше не подсвечивается:
  // закрытая вовремя задача — не просроченная.
  const doneCols = new Set(state.columns.filter((c) => c.is_done_state).map((c) => c.id));
  const taskDone = doneCols.has(task.column_id);
  const dueClass = task.due_date && !taskDone
    ? isOverdue(task.due_date)
      ? "overdue"
      : isDueSoon(task.due_date)
        ? "due-soon"
        : ""
    : null;
  // Время: на карточке показываем справа, если есть учтённое время
  // или идёт таймер — в футере, после распорки .spacer.
  const timeHtml = task.time_spent_seconds > 0 || task.timer_running
    ? `<span class="card-time${task.timer_running ? " timer-running" : ""}" role="img" aria-label="${escapeHtml(task.timer_running ? "Таймер запущен" : `Затрачено: ${formatDuration(task.time_spent_seconds)}`)}" title="${escapeHtml(task.timer_running ? "Идёт таймер" : `Затрачено: ${formatDuration(task.time_spent_seconds)}`)}">${ICONS.timer}<span>${formatDurationShort(task.time_spent_seconds)}</span></span>`
    : "";

  const priority = ["high", "medium", "normal", "low"].includes(task.priority)
    ? task.priority
    : "normal";
  const priorityLabel = PRIORITY_LABEL[priority];
  // Приоритет — угловая печать-штамп: наклонная плашка с уровнем в правом
  // верхнем углу. Не занимает строку, не спорит с названием, но узнаётся
  // сразу и выглядит как отметка на документе.
  const priorityStamp = `<span class="card-stamp card-stamp--${priority}" aria-hidden="true">${escapeHtml(priorityLabel)}</span>`;
  const columnName = state.columns.find(column => column.id === task.column_id)?.name;
  const cardDetails = [
    columnName && `Статус: ${columnName}`,
    priority && `Приоритет: ${priorityLabel}`,
    task.tags.length && `Теги: ${task.tags.join(", ")}`,
    task.subtasks_total && `Подзадачи: ${task.subtasks_done} из ${task.subtasks_total}`,
    task.comments_count && `Комментарии: ${task.comments_count}`,
    task.attachments_count && `Вложения: ${task.attachments_count}`,
    task.timer_running ? "Таймер запущен" : task.time_spent_seconds > 0 && `Учтено времени: ${formatDuration(task.time_spent_seconds)}`,
    assignee && `Исполнитель: ${assignee.name}`,
  ].filter(Boolean).join(". ");
  card.setAttribute("aria-label", `Открыть задачу: ${task.title}${cardDetails ? `. ${cardDetails}` : ""}`);
  const recurrenceNames = {
    daily: "Ежедневно",
    weekly: "Еженедельно",
    monthly: "Ежемесячно",
  };
  const recurrenceHtml = recurrenceNames[task.recurrence]
    ? `<span class="mini-meta card-recurrence" role="img" title="Повторяется: ${recurrenceNames[task.recurrence]}" aria-label="Повторяется: ${recurrenceNames[task.recurrence]}">↻</span>`
    : "";
  // Срок — компактно «до 18.09», у завершённых задач (Done/Cancelled)
  // скрываем: закрытая задача уже не «горит» и не «просрочена».
  // Срок тоже всегда резервируем место, чтобы высота карточки
  // не прыгала в зависимости от наличия даты.
  const duePart = task.due_date && !taskDone
    ? `<div class="card-due-row"><span class="card-due ${dueClass}">до ${formatDate(task.due_date)}</span></div>`
    : `<div class="card-due-row card-due-row--empty" aria-hidden="true"></div>`;
  const hasMeta = Boolean(recurrenceHtml || task.subtasks_total || task.comments_count || task.attachments_count);
  const cardFooter = hasMeta || timeHtml || assigneeHtml
    ? `
      <div class="card-footer">
        ${hasMeta ? `<div class="card-meta">
          ${recurrenceHtml}
          ${task.subtasks_total ? `<span class="mini-meta${task.subtasks_done === task.subtasks_total ? " all-done" : ""}" role="img" title="Подзадачи: ${task.subtasks_done} из ${task.subtasks_total}" aria-label="Подзадачи: ${task.subtasks_done} из ${task.subtasks_total}">${ICONS.subtasks}<span>${task.subtasks_done}/${task.subtasks_total}</span></span>` : ""}
          ${task.comments_count ? `<span class="mini-meta" role="img" title="Комментарии: ${task.comments_count}" aria-label="Комментарии: ${task.comments_count}">${ICONS.comment}<span>${task.comments_count}</span></span>` : ""}
          ${task.attachments_count ? `<span class="mini-meta" role="img" title="Вложения: ${task.attachments_count}" aria-label="Вложения: ${task.attachments_count}">${ICONS.attachment}<span>${task.attachments_count}</span></span>` : ""}
        </div>` : ""}
        ${timeHtml || assigneeHtml ? `<div class="card-side">${timeHtml}${assigneeHtml}</div>` : ""}
      </div>
    `
    : "";

  card.innerHTML = `
    ${priorityStamp}
    <div class="card-title">${escapeHtml(task.title)}</div>
    ${tagsHtml}
    ${duePart}
    ${cardFooter}
  `;

  card.addEventListener("click", () => openTaskModal(task.id));
  card.addEventListener("keydown", event => {
    if (event.target !== card) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    openTaskModal(task.id);
  });
  // ПКМ по карточке — контекстное меню: менять задачу, не открывая её
  card.addEventListener("contextmenu", (e) => {
    if (!window.matchMedia("(pointer: fine)").matches) return;
    e.preventDefault();
    openContextMenu(task.id, e.clientX, e.clientY);
  });
  card.addEventListener("dragstart", (e) => {
    card.classList.add("dragging");
    e.dataTransfer.setData("text/plain", String(task.id));
  });
  card.addEventListener("dragend", () => card.classList.remove("dragging"));

  return card;
}

// ------------------------------------------------------------
// Контекстное меню
// ------------------------------------------------------------
function openContextMenu(taskId, x, y) {
  const task = findTaskById(taskId);
  if (!task) return;
  contextMenuTaskId = taskId;

  const menu = byId("task-context-menu");

  // Поля заполняются текущими значениями задачи
  const prioritySel = byId("cm-priority");
  prioritySel.value = task.priority;

  const assigneeSel = byId("cm-assignee");
  assigneeSel.innerHTML =
    `<option value="">Без исполнителя</option>` +
    state.users
      .map((u) => `<option value="${u.id}">${escapeHtml(u.name)}</option>`)
      .join("");
  assigneeSel.value = task.assignee_id || "";

  byId("cm-due").value = task.due_date || "";

  const columnSel = byId("cm-column");
  columnSel.innerHTML = state.columns
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join("");
  columnSel.value = task.column_id;

  // Форма подзадачи всегда свёрнута при повторном открытии
  byId("cm-subtask-form").classList.add("hidden");
  byId("cm-subtask-input").value = "";

  // Показываем и замеряем, чтобы меню не вышло за границы окна
  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
}

export function closeContextMenu() {
  byId("task-context-menu").classList.add("hidden");
  contextMenuTaskId = null;
}

// id задачи нужно прочитать ДО закрытия меню — closeContextMenu() обнуляет
// contextMenuTaskId, и переданное после этого значение уже потеряно.
function currentId() {
  return contextMenuTaskId;
}

// ------------------------------------------------------------
// Привязка событий меню (вызывается один раз на старте)
// ------------------------------------------------------------
export function bindContextMenu() {
  const menu = byId("task-context-menu");

  // Клик вне меню, прокрутка/ресайз или Escape — закрывают меню
  document.addEventListener("click", (e) => {
    if (!menu.classList.contains("hidden") && !menu.contains(e.target))
      closeContextMenu();
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && !menu.classList.contains("hidden")) {
        // Не даём тому же Escape закрыть модалку под меню
        e.stopPropagation();
        closeContextMenu();
      }
    },
    true,
  );
  window.addEventListener("resize", closeContextMenu);
  window.addEventListener("scroll", closeContextMenu, true);

  // Селекты применяются сразу при изменении значения
  byId("cm-priority").addEventListener("change", async (e) => {
    const id = currentId();
    closeContextMenu();
    await actions.patchTask(id, { priority: e.target.value });
  });
  byId("cm-assignee").addEventListener("change", async (e) => {
    const id = currentId();
    closeContextMenu();
    await actions.patchTask(id, {
      assignee_id: e.target.value ? Number(e.target.value) : null,
    });
  });
  byId("cm-due").addEventListener("change", async (e) => {
    const id = currentId();
    closeContextMenu();
    await actions.patchTask(id, { due_date: e.target.value || "" });
  });
  byId("cm-column").addEventListener("change", async (e) => {
    const id = currentId();
    closeContextMenu();
    await actions.moveTaskToColumn(id, Number(e.target.value));
  });

  // «Подзадача» раскрывает инлайн-поле ввода
  document
    .querySelector('#task-context-menu [data-action="subtask"]')
    .addEventListener("click", () => {
      byId("cm-subtask-form").classList.remove("hidden");
      byId("cm-subtask-input").focus();
    });
  const subtaskHandler = async () => {
    const id = currentId();
    await actions.addSubtaskFromMenu(id);
    closeContextMenu();
  };
  byId("cm-subtask-add").addEventListener("click", subtaskHandler);
  byId("cm-subtask-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      subtaskHandler();
    }
  });

  document
    .querySelector('#task-context-menu [data-action="open"]')
    .addEventListener("click", () => {
      const id = currentId();
      closeContextMenu();
      actions.openTaskFromMenu(id);
    });
  document
    .querySelector('#task-context-menu [data-action="copy"]')
    .addEventListener("click", async () => {
      const id = currentId();
      closeContextMenu();
      await actions.copyTaskTitle(id);
    });
  document
    .querySelector('#task-context-menu [data-action="move-board"]')
    .addEventListener("click", () => {
      const id = currentId();
      closeContextMenu();
      actions.moveTaskToBoard(id);
    });
  document
    .querySelector('#task-context-menu [data-action="delete"]')
    .addEventListener("click", async () => {
      const id = currentId();
      closeContextMenu();
      await actions.deleteTaskFromMenu(id);
    });
}
