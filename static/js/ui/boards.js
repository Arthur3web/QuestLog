// ==========================================================
// Доски: выбор и создание.
//
// Переключение и информация о проекте — разные действия, поэтому
// у них разные элементы в шапке: клик по стрелке открывает меню
// выбора доски, клик по названию — боковую панель проекта.
// Переименование живёт в панели проекта (поле «Название проекта»):
// в шапке для него не осталось места, и неявный двойной клик
// путался с одиночным — оба открывали одно и то же.
// ==========================================================

import { API } from "../core/api.js";
import { byId } from "../core/dom.js";
import {
  boards, currentBoardId,
  setBoards, pushBoard, setCurrentBoardId, canManageBoard,
} from "../domain/store.js";
import { showModal, hideModal, confirmDialog } from "../core/modal.js";
import { showToast } from "../core/toast.js";
import { loadState, onStateLoaded } from "../domain/state-loader.js";

let boardMenuOpen = false;
let boardArchiveExpanded = false;

export function currentBoard() {
  return boards.find(b => b.id === currentBoardId) || null;
}

// ------------------------------------------------------------
// Название доски в шапке
// ------------------------------------------------------------
// Это кнопка открытия панели проекта, а не поле ввода: правки
// имени здесь нет, поэтому текст можно обновлять свободно.
export function renderBoardTitle() {
  const el = byId("board-title");
  if (!el) return;
  const board = currentBoard();
  el.textContent = board ? board.name : "";
}

// ------------------------------------------------------------
// Меню выбора доски
// ------------------------------------------------------------
export function renderBoardMenu() {
  const activeList = byId("board-menu-list");
  const archivedList = byId("board-menu-archived-list");
  if (!activeList || !archivedList) return;
  const createButton = byId("board-menu-create");
  if (createButton) createButton.closest(".board-menu-footer").hidden = false;

  const query = byId("board-menu-search").value.trim().toLocaleLowerCase();
  const matches = board => board.name.toLocaleLowerCase().includes(query);
  const activeBoards = boards.filter(board => !board.archived && matches(board));
  const archivedBoards = boards.filter(
    board => board.archived && canManageBoard(board) && matches(board),
  );

  activeList.innerHTML = "";
  activeBoards.forEach(board => {
    const li = document.createElement("li");
    li.className = "board-menu-row";

    const select = document.createElement("button");
    select.type = "button";
    select.className = "board-menu-item";
    select.dataset.boardId = board.id;
    select.title = board.name;
    select.textContent = board.name;
    if (board.id === currentBoardId) {
      select.classList.add("active");
      select.setAttribute("aria-current", "page");
    }
    li.appendChild(select);
    activeList.appendChild(li);
  });

  archivedList.innerHTML = "";
  archivedBoards.forEach(board => {
    const li = document.createElement("li");
    li.className = "board-menu-row archived";

    const name = document.createElement("span");
    name.className = "board-menu-archived-name";
    name.title = board.name;
    name.textContent = board.name;
    li.appendChild(name);

    if (canManageBoard(board)) {
      const restore = document.createElement("button");
      restore.type = "button";
      restore.className = "board-menu-action";
      restore.dataset.boardAction = "restore";
      restore.dataset.boardId = board.id;
      restore.textContent = "Вернуть";
      restore.title = `Восстановить доску «${board.name}»`;
      restore.setAttribute("aria-label", restore.title);
      li.appendChild(restore);
    }
    archivedList.appendChild(li);
  });

  const archiveSection = byId("board-menu-archive-section");
  const archiveToggle = byId("board-menu-archive-toggle");
  // Архив остается отдельным блоком под активными досками и свернут
  // по умолчанию, чтобы не смешиваться со списком рабочих досок.
  archiveSection.hidden = archivedBoards.length === 0;
  archivedList.hidden = !boardArchiveExpanded;
  archiveToggle.setAttribute("aria-expanded", String(boardArchiveExpanded));
  archiveToggle.textContent = `Архив (${archivedBoards.length})`;

  const empty = byId("board-menu-empty");
  empty.hidden = activeBoards.length > 0;
  empty.textContent = query
    ? "Нет совпадений среди активных досок."
    : "Нет активных досок.";
}

export function setBoardArchiveView(open) {
  boardArchiveExpanded = Boolean(open);
  renderBoardMenu();
}

function openBoardMenu() {
  boardMenuOpen = true;
  boardArchiveExpanded = false;
  byId("board-menu-search").value = "";
  renderBoardMenu();
  const menu = byId("board-menu");
  const panel = menu.querySelector(".board-menu-panel");
  const btn = byId("board-switch-btn");

  menu.classList.remove("hidden");
  btn.setAttribute("aria-expanded", "true");
  const isMobile = window.innerWidth <= 720;
  if (isMobile) panel.setAttribute("aria-modal", "true");
  else panel.removeAttribute("aria-modal");
  if (!isMobile) {
    const r = btn.getBoundingClientRect();
    const mw = panel.offsetWidth;
    const mh = panel.offsetHeight;
    let left = r.left;
    if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8);
    let top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  } else {
    panel.style.left = "";
    panel.style.top = "";
  }
  byId("board-menu-search").focus();
}

export function closeBoardMenu() {
  boardMenuOpen = false;
  const menu = byId("board-menu");
  if (menu) menu.classList.add("hidden");
  if (menu) menu.querySelector(".board-menu-panel").removeAttribute("aria-modal");
  const btn = byId("board-switch-btn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

async function switchBoard(boardId) {
  closeBoardMenu();
  if (boardId === currentBoardId) return true;
  const previousBoardId = currentBoardId;
  setCurrentBoardId(boardId);
  renderBoardTitle();
  try {
    await loadState();
    return true;
  } catch (error) {
    setCurrentBoardId(previousBoardId);
    renderBoardTitle();
    renderBoardMenu();
    showToast(`Не удалось переключить доску: ${error.message || error}`);
    // Ошибка могла случиться уже после загрузки состояния новой доски:
    // если просто вернуть id, на экране останутся её карточки, фильтры и
    // сохранённые виды — вид одной доски протёк бы на другую. Поэтому
    // заново загружаем прежнюю доску целиком.
    try {
      await loadState();
    } catch (recoveryError) {
      console.error("[QuestLog] Не удалось вернуть прежнюю доску:", recoveryError);
    }
    return false;
  }
}

export async function updateBoardArchive(boardId, archived) {
  const board = boards.find(item => item.id === boardId);
  if (!canManageBoard(board)) return;

  const verb = archived ? "Архивировать" : "Восстановить";
  const ok = await confirmDialog(
    archived
      ? `Архивировать доску «${board.name}»? Её данные сохранятся, а восстановить её можно будет из архива.`
      : `Вернуть доску «${board.name}» в список активных?`,
    { title: `${verb} доску`, okLabel: verb, danger: false, emphasize: board.name },
  );
  if (!ok) return;

  try {
    const result = await API.put(`/api/boards/${boardId}/archive`, { archived });
    board.archived = result.archived;
    if (archived && boardId === currentBoardId) {
      const replacement = boards.find(item => item.id !== boardId && !item.archived);
      if (replacement) await switchBoard(replacement.id);
    }
    renderBoardMenu();
    showToast(archived ? "Доска перемещена в архив" : "Доска восстановлена");
  } catch (error) {
    showToast(`Не удалось ${archived ? "архивировать" : "восстановить"} доску: ${error.message || error}`);
  }
}

// Переключение доски из палитры команд: тот же путь, что и через меню.
export { switchBoard };

// Кнопка «Создать» неактивна, пока название доски не введено
export function updateCreateBoardButtonState() {
  const btn = byId("create-board-btn");
  const input = byId("new-board-name");
  if (btn && input) btn.disabled = input.value.trim().length === 0;
}

export function openCreateBoardModal() {
  const input = byId("new-board-name");
  input.value = "";
  updateCreateBoardButtonState();
  showModal("board-modal");
  setTimeout(() => input.focus(), 30);
}

async function createBoardFromModal() {
  const input = byId("new-board-name");
  const name = input.value.trim();
  if (!name) return;
  const button = byId("create-board-btn");
  button.disabled = true;
  const previousBoardId = currentBoardId;
  let board;
  try {
    board = await API.post("/api/boards", { name });
  } catch (error) {
    showToast(`Не удалось создать доску: ${error.message || error}`);
    button.disabled = false;
    updateCreateBoardButtonState();
    return;
  }
  pushBoard(board);
  setCurrentBoardId(board.id);
  input.value = "";
  hideModal("board-modal");
  renderBoardTitle();
  renderBoardMenu();
  try {
    await loadState();
  } catch (error) {
    setCurrentBoardId(previousBoardId);
    renderBoardTitle();
    renderBoardMenu();
    console.error("[QuestLog] Доска создана, но её состояние не загрузилось:", error);
    showToast(`Доска создана, но не удалось открыть её: ${error.message || error}`);
  } finally {
    updateCreateBoardButtonState();
  }
}

// ------------------------------------------------------------
// Привязка событий (один раз на старте)
// ------------------------------------------------------------
export function bindBoards() {
  // Название доски обновляем после каждой загрузки состояния
  // (переключение доски, перенос задач и т.п.).onStateLoaded(renderBoardTitle);

  // Клик по названию открывает панель проекта — обработчик живёт
  // в project-drawer.js: так boards.js не зависит от панели и между
  // модулями не появляется цикл импортов.

  // Клик по кнопке-стрелке переключает меню: один обработчик и
  // открывает, и закрывает, поэтому повторный клик закрывает его всегда.
  byId("board-switch-btn").addEventListener("click", e => {
    e.stopPropagation();
    if (boardMenuOpen) closeBoardMenu();
    else openBoardMenu();
  });

  const menu = byId("board-menu");
  const search = byId("board-menu-search");
  search.addEventListener("input", renderBoardMenu);
  search.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") {
      const first = byId("board-menu-list").querySelector(".board-menu-item");
      if (first) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  menu.addEventListener("click", e => {
    if (e.target.closest("#board-menu-archive-toggle")) {
      setBoardArchiveView(!boardArchiveExpanded);
      byId("board-menu-archive-toggle")?.focus();
      return;
    }
    const action = e.target.closest(".board-menu-action");
    if (action) {
      updateBoardArchive(Number(action.dataset.boardId), action.dataset.boardAction === "archive");
      return;
    }
    const item = e.target.closest(".board-menu-item");
    if (item) switchBoard(Number(item.dataset.boardId));
  });
  menu.addEventListener("keydown", e => {
    if (e.key === "Tab" && window.innerWidth <= 720) {
      const panel = menu.querySelector(".board-menu-panel");
      const focusable = [...panel.querySelectorAll("input:not([disabled]), button:not([disabled])")]
        .filter(item => !item.closest("[hidden]"));
      if (focusable.length) {
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if ((e.shiftKey && (e.target === first || !panel.contains(e.target)))
          || (!e.shiftKey && (e.target === last || !panel.contains(e.target)))) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
      return;
    }
    const items = [...byId("board-menu-list").querySelectorAll(".board-menu-item")];
    const current = items.indexOf(e.target.closest(".board-menu-item"));
    if (!items.length || current < 0) return;
    let next = current;
    if (e.key === "ArrowDown") next = (current + 1) % items.length;
    else if (e.key === "ArrowUp") next = (current - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else return;
    e.preventDefault();
    items[next].focus();
  });
  byId("board-menu-close").addEventListener("click", closeBoardMenu);
  byId("board-menu-create").addEventListener("click", () => {
    closeBoardMenu();
    openCreateBoardModal();
  });

  // Клик вне меню закрывает его.
  document.addEventListener("click", e => {
    if (!boardMenuOpen) return;
    if (e.target.closest(".board-menu-panel") || e.target.closest("#board-switch-btn")) return;
    closeBoardMenu();
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && boardMenuOpen) {
      closeBoardMenu();
      byId("board-switch-btn").focus();
    }
  });
  window.addEventListener("resize", closeBoardMenu);
  // На десктопе меню привязано к кнопке, поэтому закрываем его при прокрутке.
  window.addEventListener("scroll", event => {
    if (!byId("board-menu").querySelector(".board-menu-panel").contains(event.target)) {
      closeBoardMenu();
    }
  }, true);

  byId("create-board-btn").addEventListener("click", createBoardFromModal);
  byId("new-board-name").addEventListener("input", updateCreateBoardButtonState);
  byId("new-board-name").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); createBoardFromModal(); }
  });
  updateCreateBoardButtonState();
}

export function renameBoard(name) {
  const board = currentBoard();
  const clean = (name || "").replace(/\s+/g, " ").trim();
  if (!board || !clean || clean === board.name) return;
  return API.put(`/api/boards/${board.id}`, { name: clean }).then((updated) => {
    board.name = updated.name;
    renderBoardTitle();
    renderBoardMenu();
    showToast("Проект переименован");
    return updated;
  });
}

// Загрузка списка досок с сервера (вызывается один раз при старте)
export async function fetchBoards() {
  setBoards(await API.get("/api/boards"));
  return boards;
}
