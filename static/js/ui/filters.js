import { byId } from "../core/dom.js";
import { LS_KEYS } from "../core/config.js";
import { confirmDialog, isModalOpen } from "../core/modal.js";
import { showToast } from "../core/toast.js";
import {
  currentBoardId,
  searchQuery,
  setSearchQuery,
  setTaskFilters,
  state,
  taskFilters,
} from "../domain/store.js";
import { onStateLoaded } from "../domain/state-loader.js";
import { focusSelect } from "./select-picker.js";

const EMPTY_FILTERS = { assigneeId: "", priority: "", tag: "", due: "" };
const PRIORITIES = new Set(["high", "medium", "normal", "low"]);
const DUE_FILTERS = new Set(["overdue", "today", "week", "none"]);

let onChange = () => {};
let savedViews = [];
let selectedViewId = "";
// Ручной набор фильтров и поиска, который был до выбора сохранённого вида.
// Его возвращает пункт «Без сохранённого вида».
let manualFilters = { ...EMPTY_FILTERS };
let manualQuery = "";
let filterPanelReturnFocus = null;
let filterPanelCloseTimer = null;
const mobileFilterPanel = window.matchMedia("(max-width: 720px)");

function storageKey(boardId) {
  return `${LS_KEYS.taskViews}${boardId}`;
}

function normalizeQuery(value) {
  return typeof value === "string" ? value : "";
}

function normalizeFilters(value) {
  if (!value || typeof value !== "object") return { ...EMPTY_FILTERS };
  return {
    assigneeId:
      value.assigneeId === "unassigned" ||
      (typeof value.assigneeId === "string" && /^\d+$/.test(value.assigneeId))
        ? value.assigneeId
        : "",
    priority: PRIORITIES.has(value.priority) ? value.priority : "",
    tag: typeof value.tag === "string" ? value.tag.trim().slice(0, 80) : "",
    due: DUE_FILTERS.has(value.due) ? value.due : "",
  };
}

function readBoardSettings() {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(currentBoardId)) || "{}");
    const views = Array.isArray(value.views)
      ? value.views.filter(
          view =>
            view &&
            typeof view.id === "string" &&
            typeof view.name === "string" &&
            view.name.trim() &&
            view.name.length <= 60,
        ).map(view => ({
          id: view.id,
          name: view.name.trim(),
          filters: normalizeFilters(view.filters),
          query: normalizeQuery(view.query),
        }))
      : [];
    const selection = value.selection || {};
    // В старых записях viewId нет вовсе. Это нужно отличать от явного
    // «Без сохранённого вида» (viewId: ""): только для старых записей вид
    // нужно будет найти по совпадению фильтров, иначе после перезагрузки
    // выбранный тогда вид снова стал бы выбранным вопреки выбору.
    const hasViewId = typeof selection.viewId === "string";
    const hasManual = Boolean(selection.manualFilters && typeof selection.manualFilters === "object");
    return {
      views,
      selection: {
        hasViewId,
        viewId: hasViewId ? selection.viewId : "",
        filters: normalizeFilters(selection.filters),
        query: normalizeQuery(selection.query),
        hasManual,
        manualFilters: normalizeFilters(selection.manualFilters),
        manualQuery: normalizeQuery(selection.manualQuery),
      },
    };
  } catch (error) {
    console.error("[QuestLog] Не удалось прочитать сохранённые представления:", error);
    showToast("Не удалось прочитать фильтры из локального хранилища");
    return { views: [], selection: {} };
  }
}

function writeBoardSettings(selection = null) {
  try {
    localStorage.setItem(
      storageKey(currentBoardId),
      JSON.stringify({
        views: savedViews,
        selection: selection || {
          viewId: selectedViewId,
          filters: taskFilters,
          query: searchQuery,
          manualFilters,
          manualQuery,
        },
      }),
    );
    return true;
  } catch (error) {
    console.error("[QuestLog] Не удалось сохранить фильтры:", error);
    showToast("Не удалось сохранить представление в локальном хранилище");
    return false;
  }
}

function dateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function hasActiveTaskFilters() {
  return Boolean(
    taskFilters.assigneeId ||
    taskFilters.priority ||
    taskFilters.tag ||
    taskFilters.due,
  );
}

export function matchesTaskFilters(task, column) {
  if (
    taskFilters.assigneeId === "unassigned" &&
    task.assignee_id != null
  ) return false;
  if (
    taskFilters.assigneeId &&
    taskFilters.assigneeId !== "unassigned" &&
    Number(task.assignee_id) !== Number(taskFilters.assigneeId)
  ) return false;
  if (taskFilters.priority && task.priority !== taskFilters.priority) return false;
  if (
    taskFilters.tag &&
    !(task.tags || []).some(tag => tag.toLocaleLowerCase().includes(taskFilters.tag.toLocaleLowerCase()))
  ) return false;

  const dueDate = task.due_date || "";
  if (!taskFilters.due) return true;
  if (taskFilters.due === "none") return !dueDate;
  if (!dueDate || column.is_done_state) return false;

  const today = dateKey(new Date());
  if (taskFilters.due === "overdue") return dueDate < today;
  if (taskFilters.due === "today") return dueDate === today;
  if (taskFilters.due === "week") {
    const nextWeek = new Date();
    nextWeek.setDate(nextWeek.getDate() + 6);
    return dueDate >= today && dueDate <= dateKey(nextWeek);
  }
  return true;
}

function populateAssignees() {
  const select = byId("task-filter-assignee");
  const selected = taskFilters.assigneeId;
  select.replaceChildren(
    new Option("Все", ""),
    new Option("Без исполнителя", "unassigned"),
  );
  state.users.forEach(user => select.add(new Option(user.name, String(user.id))));
  select.value = selected;
  if (select.value !== selected) {
    select.value = "";
    setTaskFilters({ ...taskFilters, assigneeId: "" });
  }
}

function populateSavedViews() {
  const select = byId("saved-view-select");
  select.replaceChildren(new Option("Без сохранённого вида", ""));
  savedViews.forEach(view => select.add(new Option(view.name, view.id)));
  select.value = selectedViewId;
  if (select.value !== selectedViewId) selectedViewId = "";
  byId("saved-view-delete").hidden = !selectedViewId;
  syncSavedViewControls();
}

function syncSavedViewControls() {
  const input = byId("saved-view-name");
  const hasViewData = Boolean(
    selectedViewId || hasActiveTaskFilters() || searchQuery.trim(),
  );
  const hasName = Boolean(input.value.trim());
  byId("saved-view-save").disabled = !hasName || !hasViewData;
  byId("saved-view-name-hint").textContent = !hasViewData
    ? "Задайте фильтр или поиск, чтобы сохранить представление."
    : !hasName
      ? "Введите название представления."
      : "Сохранится текущий набор фильтров и поиск.";
}

function syncControls() {
  const assignee = byId("task-filter-assignee");
  const priority = byId("task-filter-priority");
  const due = byId("task-filter-due");
  assignee.value = taskFilters.assigneeId;
  priority.value = taskFilters.priority;
  due.value = taskFilters.due;
  byId("task-filter-tag").value = taskFilters.tag;
  const toggle = byId("task-filters-toggle");
  const active = hasActiveTaskFilters();
  toggle.classList.toggle("toggle-active", active);
  toggle.setAttribute("aria-pressed", String(active));
  toggle.querySelector(".filters-label").textContent = active ? "Фильтры •" : "Фильтры";
}

function restoreBoardSettings() {
  if (!currentBoardId) return;
  const settings = readBoardSettings();
  savedViews = settings.views;
  // Вид восстанавливаем выбранным, только если его фильтры и поиск — те
  // же, что были на экране: иначе список показывал бы не то, что видно.
  const sameSelection = view =>
    JSON.stringify(view.filters) === JSON.stringify(settings.selection.filters) &&
    view.query === settings.selection.query;
  const selectedById = settings.views.find(view => view.id === settings.selection.viewId);
  // Старые записи не хранят id вида, но выбранный тогда вид должен
  // остаться выбранным: находим его по фильтрам и поиску. Если же id
  // записан явно (в том числе пустой — «Без сохранённого вида»), следуем ему,
  // чтобы осознанный отказ от вида не отменялся перезагрузкой.
  const selected = settings.selection.hasViewId
    ? (selectedById && sameSelection(selectedById) ? selectedById : null)
    : settings.views.find(sameSelection) || null;
  selectedViewId = selected ? selected.id : "";
  const filters = normalizeFilters(settings.selection.filters);
  const query = normalizeQuery(settings.selection.query);
  if (selected) {
    manualFilters = settings.selection.hasManual
      ? normalizeFilters(settings.selection.manualFilters)
      : { ...EMPTY_FILTERS };
    manualQuery = settings.selection.hasManual
      ? normalizeQuery(settings.selection.manualQuery)
      : "";
  } else {
    manualFilters = { ...filters };
    manualQuery = query;
  }
  setTaskFilters(filters);
  setSearchQuery(query);
  byId("search-input").value = searchQuery;
  populateAssignees();
  if (!selected) rememberManualSelection();
  populateSavedViews();
  syncControls();
}

function persistSelection() {
  if (!currentBoardId) return;
  return writeBoardSettings();
}

function rememberManualSelection() {
  manualFilters = { ...taskFilters };
  manualQuery = searchQuery;
}

function updateFilters(patch) {
  setTaskFilters({ ...taskFilters, ...patch });
  selectedViewId = "";
  rememberManualSelection();
  populateSavedViews();
  syncControls();
  persistSelection();
  onChange();
}

function applySavedView(view) {
  if (!selectedViewId) rememberManualSelection();
  setTaskFilters(normalizeFilters(view.filters));
  setSearchQuery(normalizeQuery(view.query));
  byId("search-input").value = searchQuery;
  selectedViewId = view.id;
  populateAssignees();
  populateSavedViews();
  syncControls();
  persistSelection();
  onChange();
}

function saveCurrentView() {
  const input = byId("saved-view-name");
  const name = input.value.trim();
  if (!name || !(selectedViewId || hasActiveTaskFilters() || searchQuery.trim())) {
    syncSavedViewControls();
    input.focus();
    return;
  }
  const existing = savedViews.find(
    view => view.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
  );
  const previousViews = savedViews;
  const previousSelection = selectedViewId;
  const view = {
    id: existing ? existing.id : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    filters: { ...taskFilters },
    query: searchQuery,
  };
  savedViews = existing
    ? savedViews.map(item => item.id === existing.id ? view : item)
    : [...savedViews, view];
  selectedViewId = view.id;
  populateSavedViews();
  input.value = "";
  syncSavedViewControls();
  if (!persistSelection()) {
    savedViews = previousViews;
    selectedViewId = previousSelection;
    populateSavedViews();
    return;
  }
  showToast(existing ? "Представление обновлено" : "Представление сохранено");
}

async function deleteSelectedView() {
  const view = savedViews.find(item => item.id === selectedViewId);
  if (!view) return;
  const confirmed = await confirmDialog(`Удалить представление «${view.name}»?`, {
    title: "Удалить представление",
    okLabel: "Удалить",
    danger: true,
  });
  if (!confirmed) return;
  const previousViews = savedViews;
  const previousManualFilters = { ...manualFilters };
  const previousManualQuery = manualQuery;
  savedViews = savedViews.filter(item => item.id !== view.id);
  selectedViewId = "";
  rememberManualSelection();
  populateSavedViews();
  if (!persistSelection()) {
    savedViews = previousViews;
    selectedViewId = view.id;
    manualFilters = previousManualFilters;
    manualQuery = previousManualQuery;
    populateSavedViews();
  }
}

function setPanelOpen(open) {
  const panel = byId("task-filters-panel");
  const toggle = byId("task-filters-toggle");
  const overlay = byId("task-filters-overlay");
  const mobile = mobileFilterPanel.matches;
  clearTimeout(filterPanelCloseTimer);
  if (open) {
    filterPanelReturnFocus = document.activeElement;
    panel.hidden = false;
    panel.inert = false;
    panel.setAttribute("aria-hidden", "false");
    if (mobile) {
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      overlay.classList.remove("hidden");
      requestAnimationFrame(() => overlay.classList.add("open"));
      requestAnimationFrame(() => {
        if (!panel.hidden) focusSelect(byId("saved-view-select"));
      });
    }
  } else {
    panel.inert = true;
    panel.setAttribute("aria-hidden", "true");
    panel.removeAttribute("role");
    panel.removeAttribute("aria-modal");
    overlay.classList.remove("open");
    filterPanelCloseTimer = setTimeout(() => {
      if (panel.getAttribute("aria-hidden") === "true") {
        panel.hidden = true;
        overlay.classList.add("hidden");
      }
    }, mobile ? 260 : 0);
    if (filterPanelReturnFocus && filterPanelReturnFocus.isConnected) {
      filterPanelReturnFocus.focus();
    }
    filterPanelReturnFocus = null;
  }
  toggle.setAttribute("aria-expanded", String(open));
}

export function persistTaskFilterSelection() {
  const selected = savedViews.find(view => view.id === selectedViewId);
  if (
    selected &&
    (
      JSON.stringify(selected.filters) !== JSON.stringify(taskFilters) ||
      selected.query !== searchQuery
    )
  ) {
    selectedViewId = "";
  }
  if (!selectedViewId) rememberManualSelection();
  populateSavedViews();
  syncControls();
  persistSelection();
}

export function bindTaskFilters(render) {
  onChange = render;
  restoreBoardSettings();
  render();
  onStateLoaded(restoreBoardSettings);

  const toggle = byId("task-filters-toggle");
  toggle.addEventListener("click", () => setPanelOpen(byId("task-filters-panel").hidden));
  byId("task-filters-close").addEventListener("click", () => setPanelOpen(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !byId("task-filters-panel").hidden) {
      setPanelOpen(false);
      return;
    }
    if (event.key !== "Tab" || byId("task-filters-panel").hidden) return;
    const panel = byId("task-filters-panel");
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
  });
  byId("task-filter-done").addEventListener("click", () => setPanelOpen(false));
  byId("task-filters-overlay").addEventListener("click", () => setPanelOpen(false));
  byId("saved-view-select").addEventListener("change", event => {
    const view = savedViews.find(item => item.id === event.target.value);
    if (view) {
      applySavedView(view);
      return;
    }
    // «Без сохранённого вида» — это ручные фильтры. Возвращаем набор,
    // который был до выбора вида, а не оставляем фильтры вида.
    selectedViewId = "";
    setTaskFilters({ ...manualFilters });
    setSearchQuery(manualQuery);
    byId("search-input").value = searchQuery;
    populateAssignees();
    rememberManualSelection();
    populateSavedViews();
    syncControls();
    persistSelection();
    onChange();
  });
  byId("task-filter-assignee").addEventListener("change", event =>
    updateFilters({ assigneeId: event.target.value }),
  );
  byId("task-filter-priority").addEventListener("change", event =>
    updateFilters({ priority: event.target.value }),
  );
  byId("task-filter-tag").addEventListener("input", event =>
    updateFilters({ tag: event.target.value }),
  );
  byId("task-filter-due").addEventListener("change", event =>
    updateFilters({ due: event.target.value }),
  );
  byId("task-filter-clear").addEventListener("click", () => {
    setTaskFilters({ ...EMPTY_FILTERS });
    setSearchQuery("");
    byId("search-input").value = "";
    selectedViewId = "";
    populateAssignees();
    rememberManualSelection();
    populateSavedViews();
    syncControls();
    persistSelection();
    onChange();
  });
  byId("saved-view-save").addEventListener("click", saveCurrentView);
  byId("saved-view-name").addEventListener("input", syncSavedViewControls);
  byId("saved-view-name").addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveCurrentView();
    }
  });
  byId("saved-view-delete").addEventListener("click", deleteSelectedView);
  document.addEventListener("click", event => {
    if (
      !byId("task-filters-panel").hidden &&
      !mobileFilterPanel.matches &&
      // Кнопки диалога удаления лежат вне шторки, но это ответ на вопрос,
      // а не клик мимо фильтров: после «Отмены» шторка должна остаться.
      !event.target.closest(".modal-overlay") &&
      !event.target.closest("#task-filters-panel") &&
      !event.target.closest("#task-filters-toggle") &&
      !event.target.closest(".select-picker-popup")
    ) setPanelOpen(false);
  });
  document.addEventListener("keydown", event => {
    const panel = byId("task-filters-panel");
    if (panel.hidden || isModalOpen()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setPanelOpen(false);
      return;
    }
    // Когда открыто меню select-picker, Tab обрабатывается самим picker'ом:
    // его popup живёт в <body> и не внутри панели фильтров, поэтому фокусную
    // трапу панели не применяем — иначе Tab из поиска перехватывается здесь.
    if (event.target instanceof Element && event.target.closest(".select-picker-popup")) {
      return;
    }
    if (!mobileFilterPanel.matches || event.key !== "Tab") return;
    const focusable = [...panel.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter(element => element.getClientRects().length > 0);
    if (!focusable.length) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }, true);
}
