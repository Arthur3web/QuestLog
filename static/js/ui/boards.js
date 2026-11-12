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
  setBoards, pushBoard, setCurrentBoardId,
} from "../domain/store.js";
import { showModal, hideModal } from "../core/modal.js";
import { showToast } from "../core/toast.js";
import { loadState, onStateLoaded } from "../domain/state-loader.js";

let boardMenuOpen = false;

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
  const menu = byId("board-menu");
  if (!menu) return;
  menu.innerHTML = "";
  boards.forEach(b => {
    const li = document.createElement("li");
    li.className = "board-menu-item" + (b.id === currentBoardId ? " active" : "");
    li.setAttribute("role", "option");
    li.tabIndex = -1;
    li.setAttribute("aria-selected", String(b.id === currentBoardId));
    li.dataset.boardId = b.id;
    li.textContent = b.name;
    menu.appendChild(li);
  });
}

function openBoardMenu() {
  boardMenuOpen = true;
  renderBoardMenu();
  const menu = byId("board-menu");
  const btn = byId("board-switch-btn");

  // Меню — position: fixed, поэтому координаты считаем от кнопки сами.
  // Сначала показываем, чтобы измерить реальный размер.
  menu.classList.remove("hidden");
  btn.setAttribute("aria-expanded", "true");
  const items = [...menu.querySelectorAll('[role="option"]')];
  const selected = items.find(item => item.getAttribute("aria-selected") === "true") || items[0];
  items.forEach(item => { item.tabIndex = item === selected ? 0 : -1; });

  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;

  // не даём меню вылезти за правый край и за нижнюю границу экрана
  let left = r.left;
  if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8);
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  if (selected) selected.focus();
}

export function closeBoardMenu() {
  boardMenuOpen = false;
  const menu = byId("board-menu");
  if (menu) menu.classList.add("hidden");
  const btn = byId("board-switch-btn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

async function switchBoard(boardId) {
  closeBoardMenu();
  if (boardId === currentBoardId) return;
  const previousBoardId = currentBoardId;
  setCurrentBoardId(boardId);
  renderBoardTitle();
  try {
    await loadState();
  } catch (error) {
    setCurrentBoardId(previousBoardId);
    renderBoardTitle();
    renderBoardMenu();
    showToast(`Не удалось переключить доску: ${error.message || error}`);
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

function openBoardModal() {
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

  // Клик по пункту меню переключает доску.
  byId("board-menu").addEventListener("click", e => {
    const item = e.target.closest(".board-menu-item");
    if (item) switchBoard(Number(item.dataset.boardId));
  });
  byId("board-menu").addEventListener("keydown", e => {
    const items = [...byId("board-menu").querySelectorAll('[role="option"]')];
    const current = items.indexOf(document.activeElement);
    if (!items.length || current < 0) return;
    let next = current;
    if (e.key === "ArrowDown") next = (current + 1) % items.length;
    else if (e.key === "ArrowUp") next = (current - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      switchBoard(Number(items[current].dataset.boardId));
      return;
    } else return;
    e.preventDefault();
    items[current].tabIndex = -1;
    items[next].tabIndex = 0;
    items[next].focus();
  });

  // Клик вне меню закрывает его.
  document.addEventListener("click", e => {
    if (!boardMenuOpen) return;
    if (e.target.closest("#board-menu") || e.target.closest("#board-switch-btn")) return;
    closeBoardMenu();
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && boardMenuOpen) {
      closeBoardMenu();
      byId("board-switch-btn").focus();
    }
  });
  window.addEventListener("resize", closeBoardMenu);
  // Меню закреплено на экране (position: fixed) — при прокрутке оно бы
  // осталось на месте и потеряло связь с кнопкой, поэтому закрываем.
  window.addEventListener("scroll", event => {
    if (event.target !== byId("board-menu")) closeBoardMenu();
  }, true);

  byId("new-board-btn").addEventListener("click", openBoardModal);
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
