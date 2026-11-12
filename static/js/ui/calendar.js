// ==========================================================
// Выезжающая панель календаря: месяц-сетка + задачи выбранного
// дня. Состояние панели локально для этого модуля.
// ==========================================================

import { byId, escapeHtml } from "../core/dom.js";
import { formatDate, toDateKey, isOverdue, isDueSoon, daysUntil } from "../core/format.js";
import { state, currentUserId, setCurrentUserId } from "../domain/store.js";
import { PRIORITY_ORDER, PRIORITY_LABEL } from "../core/config.js";
import { isModalOpen } from "../core/modal.js";
import { openTaskModal, openNewTaskModal } from "./task-modal.js";

let calendarOpen = false;
let calendarViewDate = new Date(); // отображаемый месяц
let calendarSelectedDate = toDateKey(new Date()); // выбранный день
let calendarFilter = "all"; // фильтр списка дня: all | soon | overdue | done
let calendarReturnFocus = null;

// id колонок, считающихся завершёнными (Done/Cancelled — is_done_state)
function doneColumnIds() {
  return new Set(state.columns.filter((c) => c.is_done_state).map((c) => c.id));
}

function allTasksWithDueDate() {
  const doneCols = doneColumnIds();
  const tasks = [];
  state.columns.forEach((col) =>
    col.tasks.forEach((t) => {
      if (t.due_date) tasks.push({ ...t, isDone: doneCols.has(t.column_id) });
    }),
  );
  return tasks;
}

function resetCalendarView() {
  // Каждое открытие начинается заново: текущий месяц, сегодняшняя дата
  // и полный список дня. Последняя выбранная дата/фильтр не сохраняются.
  const now = new Date();
  calendarViewDate = new Date(now.getFullYear(), now.getMonth(), 1);
  calendarSelectedDate = toDateKey(now);
  calendarFilter = "all";
  byId("calendar-filters").querySelectorAll(".cal-filter").forEach((button) => {
    button.classList.toggle("active", button.dataset.calFilter === "all");
  });
}

function open() {
  calendarOpen = true;
  calendarReturnFocus = document.activeElement;
  resetCalendarView();
  const panel = byId("calendar-panel");
  panel.inert = false;
  panel.setAttribute("aria-hidden", "false");
  panel.classList.add("open");
  byId("calendar-toggle-btn").setAttribute("aria-expanded", "true");
  const overlay = byId("calendar-overlay");
  overlay.classList.remove("hidden");
  requestAnimationFrame(() => overlay.classList.add("open"));
  byId("calendar-close-btn").focus();
  render();
}

function close() {
  calendarOpen = false;
  const panel = byId("calendar-panel");
  panel.classList.remove("open");
  panel.setAttribute("aria-hidden", "true");
  panel.inert = true;
  byId("calendar-toggle-btn").setAttribute("aria-expanded", "false");
  const overlay = byId("calendar-overlay");
  overlay.classList.remove("open");
  setTimeout(() => {
    if (!calendarOpen) overlay.classList.add("hidden");
  }, 220);
  if (calendarReturnFocus && calendarReturnFocus.isConnected) {
    calendarReturnFocus.focus();
  }
  calendarReturnFocus = null;
}

function buildMonthGrid(tasksByDay) {
  const year = calendarViewDate.getFullYear();
  const month = calendarViewDate.getMonth();
  byId("calendar-month-label").textContent = calendarViewDate.toLocaleDateString("ru-RU", {
    month: "long", year: "numeric",
  });

  const grid = byId("calendar-grid");
  grid.innerHTML = "";
  ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].forEach((weekday) => {
    const element = document.createElement("div");
    element.className = "calendar-weekday";
    element.textContent = weekday;
    grid.appendChild(element);
  });

  const startDate = new Date(year, month, 1 - ((new Date(year, month, 1).getDay() + 6) % 7));
  const todayKey = toDateKey(new Date());
  for (let index = 0; index < 42; index++) {
    const date = new Date(startDate);
    date.setDate(startDate.getDate() + index);
    const key = toDateKey(date);
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "calendar-day";
    if (date.getMonth() !== month) cell.classList.add("other-month");
    if (key === todayKey) cell.classList.add("today");
    if (key === calendarSelectedDate) cell.classList.add("selected");
    cell.textContent = date.getDate();

    const tasks = tasksByDay[key] || [];
    const taskCount = tasks.length;
    const taskNoun = taskCount === 1 ? "задача" : taskCount > 1 && taskCount < 5 ? "задачи" : "задач";
    const active = tasks.filter((task) => !task.isDone);
    // Старший приоритет среди незавершённых задач дня. На узком экране
    // список задач дня скрыт, и день получает короткий цветной маркер
    // (см. CSS), поэтому приоритет виден и на телефоне.
    const dayPriority = PRIORITY_ORDER.find(level =>
      active.some(task => (PRIORITY_ORDER.includes(task.priority) ? task.priority : "normal") === level),
    );
    if (dayPriority) cell.dataset.priority = dayPriority;
    cell.setAttribute(
      "aria-label",
      `${date.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" })}, ${taskCount} ${taskNoun}` +
        (dayPriority ? `, приоритет: ${PRIORITY_LABEL[dayPriority]}` : ""),
    );
    cell.setAttribute("aria-pressed", String(key === calendarSelectedDate));
    if (key === todayKey) cell.setAttribute("aria-current", "date");
    if (active.length && isDueSoon(key, 1)) cell.classList.add("due-soon-day");
    if (active.length && isOverdue(key)) cell.classList.add("overdue-day");
    if (tasks.length) {
      const dots = document.createElement("span");
      dots.className = "day-dots";
      for (let dotIndex = 0; dotIndex < Math.min(tasks.length - active.length, 3); dotIndex++) {
        const dot = document.createElement("span");
        dot.className = "day-dot done";
        dots.appendChild(dot);
      }
      for (let dotIndex = 0; dotIndex < Math.min(active.length, 3); dotIndex++) {
        const dot = document.createElement("span");
        dot.className = "day-dot";
        dots.appendChild(dot);
      }
      cell.appendChild(dots);
    }
    cell.addEventListener("click", () => {
      if (cell.classList.contains("other-month")) {
        calendarViewDate = new Date(date.getFullYear(), date.getMonth(), 1);
      }
      calendarSelectedDate = key;
      render();
    });
    grid.appendChild(cell);
  }
}

function badgeFor(task, carried) {
  if (carried) return `<span class="due-badge">${-daysUntil(task.due_date)} дн.</span>`;
  if (!task.isDone && isOverdue(task.due_date)) return '<span class="due-badge">просрочена</span>';
  if (!task.isDone && isDueSoon(task.due_date, 1)) return '<span class="due-badge soon">горит</span>';
  return "";
}

function computeDayRows(tasksByDay) {
  const dayTasks = (tasksByDay[calendarSelectedDate] || []).slice().sort((a, b) => {
    if (a.isDone !== b.isDone) return a.isDone ? 1 : -1;
    const aOver = !a.isDone && isOverdue(a.due_date) ? 1 : 0;
    const bOver = !b.isDone && isOverdue(b.due_date) ? 1 : 0;
    if (aOver !== bOver) return bOver - aOver;
    const pa = PRIORITY_ORDER.indexOf(a.priority);
    const pb = PRIORITY_ORDER.indexOf(b.priority);
    return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
  });
  const dayIds = new Set(dayTasks.map((task) => task.id));
  const carriedOver = Object.values(tasksByDay).flat().filter((task) =>
    !task.isDone && isOverdue(task.due_date) && task.due_date < calendarSelectedDate && !dayIds.has(task.id),
  );
  const isFiltered = calendarFilter !== "all";
  let rows = [];
  if (isFiltered && calendarFilter === "soon") {
    rows = dayTasks.filter((task) => !task.isDone && isDueSoon(task.due_date, 1)).map((task) => ({ task }));
  } else if (isFiltered && calendarFilter === "overdue") {
    rows = [...dayTasks, ...carriedOver]
      .filter((task) => !task.isDone && isOverdue(task.due_date))
      .sort((a, b) => a.due_date.localeCompare(b.due_date))
      .map((task) => ({ task, badge: badgeFor(task, true) }));
  } else if (isFiltered && calendarFilter === "done") {
    rows = dayTasks.filter((task) => task.isDone).map((task) => ({ task }));
  } else {
    rows = dayTasks.map((task) => ({ task, badge: badgeFor(task, false) }));
    rows.push(...carriedOver.map((task) => ({ task, badge: badgeFor(task, true), carried: true })));
  }
  return { rows, dayTasks, carriedOver, isFiltered };
}

function renderDayList({ rows, dayTasks, carriedOver, isFiltered }) {
  const taskCount = dayTasks.length;
  const taskNoun = taskCount === 1 ? "задача" : taskCount > 1 && taskCount < 5 ? "задачи" : "задач";
  byId("calendar-selected-summary").textContent = taskCount
    ? `${formatDate(calendarSelectedDate)} · ${taskCount} ${taskNoun}`
    : `${formatDate(calendarSelectedDate)} · нет задач`;
  byId("calendar-add-task").textContent = `+ Создать задачу на ${formatDate(calendarSelectedDate)}`;
  const filterLabel = { soon: "Горящие", overdue: "Просроченные", done: "Готовые" }[calendarFilter];
  byId("calendar-day-heading").textContent = filterLabel
    ? `${filterLabel} · ${formatDate(calendarSelectedDate)}`
    : `Задачи на ${formatDate(calendarSelectedDate)}`;
  const dayList = byId("calendar-day-list");
  dayList.innerHTML = "";
  if (!rows.length) {
    dayList.innerHTML = `<span class="hint-text">${dayTasks.length || carriedOver.length ? "Под фильтр ничего не подходит." : "На этот день задач нет."}</span>`;
    return;
  }
  rows.forEach(({ task, badge, carried }) => {
    if (!isFiltered && carried && !dayList.querySelector(".calendar-overdue-heading")) {
      const heading = document.createElement("div");
      heading.className = "calendar-overdue-heading";
      heading.textContent = `Просроченные из прошлых дней (${carriedOver.length})`;
      dayList.appendChild(heading);
    }
    const row = document.createElement("div");
    row.className = "calendar-day-item" + (task.isDone ? " done" : "");
    const priority = ["high", "medium", "normal", "low"].includes(task.priority)
      ? task.priority
      : "normal";
    const priorityLabel = PRIORITY_LABEL[priority];
    // Приоритет — компактный маркер (та же «печать», но без текста):
    // в плотной строке дня подпись не помещается. Текстовый штамп
    // с уровнем живёт на карточках доски и в выборе приоритета.
    const priorityHtml = `<span class="priority-mark priority-${priority}" role="img" aria-label="Приоритет: ${escapeHtml(priorityLabel)}" title="Приоритет: ${escapeHtml(priorityLabel)}"></span>`;
    row.innerHTML = `${priorityHtml}<span class="title">${escapeHtml(task.title)}</span>${badge || ""}`;
    row.addEventListener("click", () => { close(); openTaskModal(task.id); });
    dayList.appendChild(row);
  });
}

function render() {
  const tasksByDay = Object.create(null);
  allTasksWithDueDate().forEach((task) => {
    (tasksByDay[task.due_date] ||= []).push(task);
  });
  buildMonthGrid(tasksByDay);
  renderDayList(computeDayRows(tasksByDay));
}

export function bindCalendar() {
  byId("calendar-toggle-btn").addEventListener("click", () => {
    if (calendarOpen) close();
    else open();
  });
  byId("calendar-close-btn").addEventListener("click", close);
  byId("calendar-add-task").addEventListener("click", async () => {
    if (!calendarSelectedDate) return;
    if (!currentUserId && state.users.length) setCurrentUserId(state.users[0].id);
    close();
    // Задача записывается в БД только по кнопке «Создать» —
    // выбранный день подставляется в форму как срок.
    await openNewTaskModal({ dueDate: calendarSelectedDate });
  });
  byId("calendar-overlay").addEventListener("click", close);

  // Фильтр списка задач дня
  byId("calendar-filters").addEventListener("click", (e) => {
    const btn = e.target.closest(".cal-filter");
    if (!btn) return;
    calendarFilter = btn.dataset.calFilter;
    byId("calendar-filters").querySelectorAll(".cal-filter")
      .forEach((b) => b.classList.toggle("active", b === btn));
    render();
  });
  byId("calendar-prev-month").addEventListener("click", () => {
    calendarViewDate = new Date(
      calendarViewDate.getFullYear(),
      calendarViewDate.getMonth() - 1,
      1,
    );
    render();
  });
  byId("calendar-next-month").addEventListener("click", () => {
    calendarViewDate = new Date(
      calendarViewDate.getFullYear(),
      calendarViewDate.getMonth() + 1,
      1,
    );
    render();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Tab" && calendarOpen && !isModalOpen()) {
      const panel = byId("calendar-panel");
      const focusable = [...panel.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )].filter(element => element.getClientRects().length > 0);
      if (focusable.length) {
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    if (e.key === "Escape" && calendarOpen && !isModalOpen()) close();
  });
}
