// Проверки фильтра по исполнителю без сервера: только состояние store
// и сохранённый выбор в localStorage. Отдельная доска, чтобы не читать
// реальные настройки пользователя.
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

const BOARD_ID = 987654;
const STORAGE_KEY = `tb_task_views_${BOARD_ID}`;
const EMPTY_FILTERS = { assigneeId: "", priority: "", tag: "", due: "" };

localStorage.clear();
localStorage.setItem("tb_board_id", String(BOARD_ID));

const store = await import("../../static/js/domain/store.js");
const { bindTaskFilters, matchesTaskFilters } = await import(
  "../../static/js/ui/filters.js"
);

const ACTIVE_COLUMN = { is_done_state: 0 };

function task(fields = {}) {
  return {
    id: 1,
    title: "Проверить сценарий",
    assignee_id: null,
    priority: "normal",
    tags: [],
    due_date: "",
    ...fields,
  };
}

function setupDom() {
  document.body.innerHTML = `
    <input id="search-input">
    <button id="task-filters-toggle" aria-pressed="false">
      <span class="filters-label"></span>
    </button>
    <select id="task-filter-assignee"></select>
    <select id="task-filter-priority"></select>
    <select id="task-filter-due"></select>
    <input id="task-filter-tag">
    <div id="task-filters-panel">
      <button id="task-filters-close"></button>
      <button id="task-filter-done"></button>
      <button id="task-filter-clear"></button>
      <select id="saved-view-select"></select>
      <button id="saved-view-delete"></button>
      <button id="saved-view-save" disabled></button>
      <input id="saved-view-name" aria-describedby="saved-view-name-hint">
      <p id="saved-view-name-hint"></p>
    </div>
    <div id="task-filters-overlay" class="hidden"></div>
    <div id="toast" class="hidden"></div>
    <div id="confirm-modal" class="modal-overlay hidden">
      <h3 id="confirm-title"></h3>
      <p id="confirm-text"></p>
      <button id="confirm-cancel" class="btn-secondary"></button>
      <button id="confirm-ok" class="btn-delete"></button>
    </div>
  `;
}

test("фильтр по исполнителю скрывает задачу другого пользователя", () => {
  store.setTaskFilters({ ...EMPTY_FILTERS, assigneeId: "1" });

  assert.equal(matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN), false);
  assert.equal(matchesTaskFilters(task({ assignee_id: 1 }), ACTIVE_COLUMN), true);
  assert.equal(matchesTaskFilters(task({ assignee_id: null }), ACTIVE_COLUMN), false);
});

test("выбор себя сохраняется после перезагрузки", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [],
    selection: { filters: { ...EMPTY_FILTERS }, query: "" },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();

  let renders = 0;
  bindTaskFilters(() => { renders += 1; });
  const assignee = document.getElementById("task-filter-assignee");
  assert.equal(assignee.value, "");

  assignee.value = "1";
  assignee.dispatchEvent(new Event("change", { bubbles: true }));

  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.selection.filters.assigneeId, "1");
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.ok(renders > 0);
  assert.match(
    document.querySelector(".filters-label").textContent,
    /^Фильтры •$/,
  );

  // Имитация перезагрузки: состояние в памяти сброшено, выбор читается
  // только из localStorage при повторной инициализации.
  store.setTaskFilters({ ...EMPTY_FILTERS });
  bindTaskFilters(() => {});
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(document.getElementById("task-filter-assignee").value, "1");
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    false,
  );
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 1 }), ACTIVE_COLUMN),
    true,
  );
});

test("сохранение вида требует фильтр или поиск и имя рядом с полем", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [],
    selection: { filters: { ...EMPTY_FILTERS }, query: "" },
  }));
  store.setState({ board_id: BOARD_ID, users: [], columns: [] });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  store.setSearchQuery("");
  setupDom();
  bindTaskFilters(() => {});

  const name = document.getElementById("saved-view-name");
  const save = document.getElementById("saved-view-save");
  const hint = document.getElementById("saved-view-name-hint");
  assert.equal(save.disabled, true);
  assert.match(hint.textContent, /фильтр или поиск/);

  name.value = "Рабочие задачи";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(save.disabled, true, "пустой вид нельзя сохранить даже с названием");

  const tag = document.getElementById("task-filter-tag");
  tag.value = "Работа";
  tag.dispatchEvent(new Event("input", { bubbles: true }));

  assert.equal(save.disabled, false);

  name.value = "";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(save.disabled, true, "название обязательно");
  assert.match(hint.textContent, /Введите название/);
  save.click();
  assert.equal(document.getElementById("toast").classList.contains("hidden"), true);
});

test("старый вид с onlyMine открывается и игнорирует флаг", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "legacy-only-mine",
        name: "Старый вид",
        filters: { onlyMine: true, ...EMPTY_FILTERS },
        query: "",
      },
    ],
    selection: { filters: { ...EMPTY_FILTERS }, query: "" },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  const option = [...select.options].find(item => item.textContent === "Старый вид");
  assert.ok(option, "старый вид должен быть в списке");
  select.value = option.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));

  assert.equal(store.taskFilters.assigneeId, "");
  assert.equal("onlyMine" in store.taskFilters, false);
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    true,
    "onlyMine не должен скрывать чужие задачи",
  );
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal("onlyMine" in saved.selection.filters, false);
});

test("новый вид сохраняется без onlyMine и возвращает исполнителя после перезагрузки", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [],
    selection: { filters: { ...EMPTY_FILTERS }, query: "" },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  const assignee = document.getElementById("task-filter-assignee");
  assignee.value = "1";
  assignee.dispatchEvent(new Event("change", { bubbles: true }));
  const name = document.getElementById("saved-view-name");
  name.value = "Мои задачи";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  document.getElementById("saved-view-save").click();

  let saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  const view = saved.views.find(item => item.name === "Мои задачи");
  assert.ok(view, "новый вид должен сохраниться");
  assert.equal(view.filters.assigneeId, "1");
  assert.equal("onlyMine" in view.filters, false);
  assert.equal("onlyMine" in saved.selection.filters, false);

  // Снимаем выбор, чтобы после перезагрузки фильтр взялся из вида,
  // а не из сохранённого текущего выбора.
  assignee.value = "";
  assignee.dispatchEvent(new Event("change", { bubbles: true }));
  store.setTaskFilters({ ...EMPTY_FILTERS });
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  const option = [...select.options].find(item => item.textContent === "Мои задачи");
  assert.ok(option, "вид должен пережить перезагрузку");
  select.value = option.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));

  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    false,
    "чужак должен скрыться после открытия вида",
  );
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 1 }), ACTIVE_COLUMN),
    true,
  );
  saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.selection.filters.assigneeId, "1");
  assert.equal("onlyMine" in saved.selection.filters, false);
});

test("сохранённый вид с исполнителем открывается после перезагрузки и скрывает чужих", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "assignee-after-reload",
        name: "Только мои: QA",
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: { filters: { ...EMPTY_FILTERS }, query: "" },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  // После инициализации сохранённый вид ещё не открыт: видны все задачи.
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    true,
  );

  let select = document.getElementById("saved-view-select");
  let option = [...select.options].find(item => item.textContent === "Только мои: QA");
  assert.ok(option, "вид должен быть в списке после перезагрузки");
  select.value = option.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));

  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    false,
    "чужая задача должна скрыться после открытия вида",
  );
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 1 }), ACTIVE_COLUMN),
    true,
  );

  // Вторая перезагрузка: выбор вида уже сохранён и должен восстановиться.
  store.setTaskFilters({ ...EMPTY_FILTERS });
  bindTaskFilters(() => {});
  select = document.getElementById("saved-view-select");
  option = [...select.options].find(item => item.textContent === "Только мои: QA");
  assert.ok(option, "вид должен остаться после перезагрузки");
  assert.equal(document.getElementById("task-filter-assignee").value, "1");
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    false,
    "после перезагрузки чужая задача снова скрыта",
  );
});

test("удаление вида сбрасывает выбор и убирает его после перезагрузки", async () => {
  const viewName = "Удалить меня";
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "delete-me",
        name: viewName,
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: { filters: { ...EMPTY_FILTERS, assigneeId: "1" }, query: "" },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  const option = [...select.options].find(item => item.textContent === viewName);
  assert.ok(option, "вид должен быть в списке до удаления");
  select.value = option.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));

  const deleteButton = document.getElementById("saved-view-delete");
  assert.equal(deleteButton.hidden, false);
  deleteButton.click();
  assert.equal(document.getElementById("confirm-modal").hidden, false);
  assert.match(document.getElementById("confirm-text").textContent, /Удалить меня/);
  document.getElementById("confirm-ok").click();
  await new Promise(resolve => setTimeout(resolve, 0));

  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.views.length, 0, "вид должен исчезнуть из localStorage");
  assert.equal(
    document.getElementById("saved-view-select").value,
    "",
    "выбор вида должен сброситься",
  );
  assert.equal(document.getElementById("saved-view-delete").hidden, true);

  // Имитация перезагрузки: список читается заново из localStorage.
  store.setTaskFilters({ ...EMPTY_FILTERS });
  bindTaskFilters(() => {});
  const reloaded = document.getElementById("saved-view-select");
  assert.equal(
    [...reloaded.options].some(item => item.textContent === viewName),
    false,
    "удалённый вид не должен вернуться после перезагрузки",
  );
});

test("отмена удаления сохраняет вид и выбор после перезагрузки", async () => {
  const viewName = "Не удалять";
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "keep-me",
        name: viewName,
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: { filters: { ...EMPTY_FILTERS, assigneeId: "1" }, query: "" },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  let select = document.getElementById("saved-view-select");
  let option = [...select.options].find(item => item.textContent === viewName);
  assert.ok(option, "вид должен быть в списке до удаления");
  select.value = option.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));

  document.getElementById("saved-view-delete").click();
  assert.equal(document.getElementById("confirm-modal").hidden, false);
  document.getElementById("confirm-cancel").click();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(
    document.getElementById("task-filters-panel").hidden,
    false,
    "отмена не должна закрывать шторку фильтров",
  );

  let saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.views.length, 1, "отмена не должна удалять вид");
  assert.equal(saved.views[0].filters.assigneeId, "1");
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(
    document.getElementById("saved-view-select").value,
    option.value,
    "выбор вида не должен сбрасываться при отмене",
  );

  // Перезагрузка: вид остаётся в списке, выбранным в нём, а фильтр
  // по исполнителю — в выборе.
  store.setTaskFilters({ ...EMPTY_FILTERS });
  bindTaskFilters(() => {});
  select = document.getElementById("saved-view-select");
  option = [...select.options].find(item => item.textContent === viewName);
  assert.ok(option, "вид должен пережить перезагрузку");
  assert.equal(
    select.value,
    option.value,
    "вид должен остаться выбранным после перезагрузки",
  );
  assert.equal(document.getElementById("saved-view-delete").hidden, false);
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    false,
  );

  select.value = option.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.views.length, 1);
  assert.equal(saved.views[0].name, viewName);
});

test("старая запись без viewId возвращает выбранный вид по фильтрам", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "legacy-no-viewid",
        name: "Без id в записи",
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: { filters: { ...EMPTY_FILTERS, assigneeId: "1" }, query: "" },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  const option = [...select.options].find(item => item.textContent === "Без id в записи");
  assert.ok(option, "вид должен быть в списке после перезагрузки");
  assert.equal(
    select.value,
    option.value,
    "вид из старой записи должен остаться выбранным",
  );
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(document.getElementById("saved-view-delete").hidden, false);
});

test("явные «Без сохранённого вида» не превращаются в вид после перезагрузки", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "explicit-current",
        name: "Совпадает с текущими",
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: {
      viewId: "",
      filters: { ...EMPTY_FILTERS, assigneeId: "1" },
      query: "",
    },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  assert.equal(select.value, "", "явный выбор «Без сохранённого вида» должен сохраниться");
  assert.equal(store.taskFilters.assigneeId, "1", "фильтр при этом восстанавливается");
  assert.equal(document.getElementById("saved-view-delete").hidden, true);
});

test("«Без сохранённого вида» при выбранном виде сбрасывают фильтры вида и сохраняются после перезагрузки", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "explicit-current",
        name: "Совпадает с текущими",
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: {
      viewId: "explicit-current",
      filters: { ...EMPTY_FILTERS, assigneeId: "1" },
      query: "",
    },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS, assigneeId: "1" });
  setupDom();
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  assert.equal(
    select.value,
    "explicit-current",
    "до отказа вид должен быть выбран",
  );

  select.value = "";
  select.dispatchEvent(new Event("change", { bubbles: true }));

  assert.equal(
    select.value,
    "",
    "явный выбор «Без сохранённого вида» должен примениться сразу",
  );
  assert.equal(store.taskFilters.assigneeId, "", "фильтры вида должны сброситься");
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(
    saved.selection.viewId,
    "",
    "отказ от вида должен быть записан в localStorage",
  );
  assert.equal(saved.selection.filters.assigneeId, "");

  // Имитация перезагрузки: отказ не должен откатиться к прежнему виду.
  store.setTaskFilters({ ...EMPTY_FILTERS });
  bindTaskFilters(() => {});
  const reloaded = document.getElementById("saved-view-select");
  assert.equal(
    reloaded.value,
    "",
    "после перезагрузки должен остаться «Без сохранённого вида»",
  );
  assert.equal(store.taskFilters.assigneeId, "");
});

test("возврат к «Без сохранённого вида» восстанавливает ручные фильтры и поиск", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "view-a",
        name: "Вид A",
        filters: { ...EMPTY_FILTERS, assigneeId: "unassigned", priority: "high", due: "overdue" },
        query: "вид а",
      },
      {
        id: "view-b",
        name: "Вид B",
        filters: { ...EMPTY_FILTERS, assigneeId: "2", priority: "low", due: "today" },
        query: "вид б",
      },
    ],
    selection: {
      viewId: "",
      filters: { ...EMPTY_FILTERS, assigneeId: "1" },
      query: "свои",
    },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  store.setSearchQuery("");
  setupDom();
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  const viewA = [...select.options].find(item => item.textContent === "Вид A");
  const viewB = [...select.options].find(item => item.textContent === "Вид B");
  assert.equal(select.value, "");
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(store.searchQuery, "свои");
  assert.equal(document.getElementById("search-input").value, "свои");

  select.value = viewA.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(store.taskFilters.assigneeId, "unassigned");
  assert.equal(store.taskFilters.priority, "high");
  assert.equal(store.taskFilters.due, "overdue");
  assert.equal(store.searchQuery, "вид а");

  // Переход от одного вида к другому не затирает ручной набор.
  select.value = viewB.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(store.taskFilters.assigneeId, "2");
  assert.equal(store.searchQuery, "вид б");
  let saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.selection.manualFilters.assigneeId, "1");
  assert.equal(saved.selection.manualQuery, "свои");

  select.value = "";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(select.value, "");
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(store.taskFilters.priority, "");
  assert.equal(store.taskFilters.due, "");
  assert.equal(store.searchQuery, "свои");
  assert.equal(document.getElementById("search-input").value, "свои");
  assert.equal(document.getElementById("saved-view-delete").hidden, true);
  saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.selection.viewId, "");
  assert.equal(saved.selection.filters.assigneeId, "1");
  assert.equal(saved.selection.manualFilters.assigneeId, "1");
  assert.equal(saved.selection.manualQuery, "свои");

  // Перезагрузка при выбранном виде сохраняет и вид, и ручной набор.
  select.value = viewB.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  assert.equal(saved.selection.viewId, "view-b");
  assert.equal(saved.selection.manualFilters.assigneeId, "1");
  assert.equal(saved.selection.manualQuery, "свои");

  store.setTaskFilters({ ...EMPTY_FILTERS });
  store.setSearchQuery("");
  bindTaskFilters(() => {});
  const reloaded = document.getElementById("saved-view-select");
  const reloadedViewB = [...reloaded.options].find(item => item.textContent === "Вид B");
  assert.equal(reloaded.value, reloadedViewB.value);
  assert.equal(store.taskFilters.assigneeId, "2");
  assert.equal(store.searchQuery, "вид б");

  reloaded.value = "";
  reloaded.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(reloaded.value, "");
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(store.taskFilters.priority, "");
  assert.equal(store.taskFilters.due, "");
  assert.equal(store.searchQuery, "свои");
  assert.equal(document.getElementById("search-input").value, "свои");
});

test("переключение доски не переносит её вид на другую, а возвращение — восстанавливает", () => {
  const OTHER_BOARD = 777;
  const OTHER_KEY = `tb_task_views_${OTHER_BOARD}`;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "board-a",
        name: "Вид A",
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: {
      viewId: "board-a",
      filters: { ...EMPTY_FILTERS, assigneeId: "1" },
      query: "",
    },
  }));
  localStorage.setItem(OTHER_KEY, JSON.stringify({
    views: [
      {
        id: "board-b",
        name: "Вид B",
        filters: { ...EMPTY_FILTERS, assigneeId: "3" },
        query: "",
      },
    ],
    selection: {
      viewId: "board-b",
      filters: { ...EMPTY_FILTERS, assigneeId: "3" },
      query: "",
    },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [
      { id: 1, name: "Первый" },
      { id: 2, name: "Второй" },
      { id: 3, name: "Третий" },
      { id: 4, name: "Четвёртый" },
    ],
    columns: [],
  });
  store.setCurrentBoardId(BOARD_ID);
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  let select = document.getElementById("saved-view-select");
  let option = [...select.options].find(item => item.textContent === "Вид A");
  assert.ok(option, "вид своей доски должен быть выбран при открытии");
  assert.equal(select.value, option.value);
  assert.equal(store.taskFilters.assigneeId, "1");

  // Переключение на другую доску: после loadState фильтры и виды
  // восстанавливаются из её собственной записи.
  store.setCurrentBoardId(OTHER_BOARD);
  bindTaskFilters(() => {});
  select = document.getElementById("saved-view-select");
  option = [...select.options].find(item => item.textContent === "Вид B");
  assert.ok(option, "вид другой доски должен сменить прежний");
  assert.equal(select.value, option.value);
  assert.equal(store.taskFilters.assigneeId, "3");
  assert.equal(
    [...select.options].some(item => item.textContent === "Вид A"),
    false,
    "вид прежней доски не должен протечь на другую",
  );
  assert.equal(document.getElementById("saved-view-delete").hidden, false);

  // Возвращение на прежнюю доску: её вид и фильтр должны вернуться.
  store.setCurrentBoardId(BOARD_ID);
  bindTaskFilters(() => {});
  select = document.getElementById("saved-view-select");
  option = [...select.options].find(item => item.textContent === "Вид A");
  assert.ok(option, "вид прежней доски должен вернуться");
  assert.equal(select.value, option.value);
  assert.equal(store.taskFilters.assigneeId, "1");
  assert.equal(
    [...select.options].some(item => item.textContent === "Вид B"),
    false,
  );

  // Записи досок не перепутаны: переключение не пишет в чужой ключ.
  assert.equal(JSON.parse(localStorage.getItem(STORAGE_KEY)).views[0].name, "Вид A");
  assert.equal(JSON.parse(localStorage.getItem(OTHER_KEY)).views[0].name, "Вид B");
  assert.equal(localStorage.getItem("tb_board_id"), String(BOARD_ID));
});

test("старый формат без viewId: выбраны «Без сохранённого вида», но фильтры вида применились", () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "legacy-current-filters",
        name: "Совпадает по фильтрам",
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: {
      filters: { ...EMPTY_FILTERS, assigneeId: "1" },
      query: "другой поиск",
    },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Я" }, { id: 2, name: "Другой" }],
    columns: [],
  });
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  const select = document.getElementById("saved-view-select");
  assert.equal(
    select.value,
    "",
    "в старом формате без viewId список должен показать «Без сохранённого вида»",
  );
  assert.equal(
    store.taskFilters.assigneeId,
    "1",
    "фильтр сохранённого вида всё равно должен примениться",
  );
  assert.equal(document.getElementById("saved-view-delete").hidden, true);
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 2 }), ACTIVE_COLUMN),
    false,
    "чужая задача должна скрыться по фильтру вида",
  );
  assert.equal(
    matchesTaskFilters(task({ assignee_id: 1 }), ACTIVE_COLUMN),
    true,
  );
});

test("переключение на доску без сохранённых настроек не сохраняет вид и фильтр прежней доски", () => {
  const OTHER_BOARD = 778;
  const OTHER_KEY = `tb_task_views_${OTHER_BOARD}`;
  localStorage.removeItem(OTHER_KEY);
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    views: [
      {
        id: "board-a",
        name: "Вид A",
        filters: { ...EMPTY_FILTERS, assigneeId: "1" },
        query: "",
      },
    ],
    selection: {
      viewId: "board-a",
      filters: { ...EMPTY_FILTERS, assigneeId: "1" },
      query: "",
    },
  }));
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Первый" }, { id: 2, name: "Второй" }],
    columns: [],
  });
  store.setCurrentBoardId(BOARD_ID);
  store.setTaskFilters({ ...EMPTY_FILTERS });
  setupDom();
  bindTaskFilters(() => {});

  let select = document.getElementById("saved-view-select");
  let option = [...select.options].find(item => item.textContent === "Вид A");
  assert.ok(option, "на первой доске вид должен быть выбран");
  assert.equal(select.value, option.value);
  assert.equal(store.taskFilters.assigneeId, "1");

  // Переключение на доску без сохранённых представлений: ни вид, ни
  // фильтр первой доски не должны остаться.
  store.setCurrentBoardId(OTHER_BOARD);
  bindTaskFilters(() => {});
  select = document.getElementById("saved-view-select");
  assert.equal(
    select.value,
    "",
    "на доске без настроек должен быть «Без сохранённого вида»",
  );
  assert.equal(
    [...select.options].some(item => item.textContent === "Вид A"),
    false,
    "вид первой доски не должен протечь на другую доску",
  );
  assert.equal(store.taskFilters.assigneeId, "", "фильтр первой доски не должен остаться");
  assert.equal(document.getElementById("saved-view-delete").hidden, true);

  // Возвращение на первую доску восстанавливает её вид и фильтр.
  store.setCurrentBoardId(BOARD_ID);
  bindTaskFilters(() => {});
  select = document.getElementById("saved-view-select");
  option = [...select.options].find(item => item.textContent === "Вид A");
  assert.ok(option, "вид первой доски должен вернуться");
  assert.equal(select.value, option.value);
  assert.equal(store.taskFilters.assigneeId, "1");
});

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("filter panel closes on Escape and returns focus", async () => {
  setupDom();
  store.setCurrentBoardId(BOARD_ID);
  store.setState({
    board_id: BOARD_ID,
    users: [{ id: 1, name: "Алиса" }],
    columns: [{ id: 1, name: "Todo", is_done_state: 0, tasks: [] }],
  });
  const render = () => {};
  bindTaskFilters(render);

  const toggle = document.getElementById("task-filters-toggle");
  toggle.focus();
  toggle.click();
  const panel = document.getElementById("task-filters-panel");
  assert.equal(panel.hidden, false);

  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.equal(panel.hidden, true);
  assert.equal(document.activeElement, toggle);
});
