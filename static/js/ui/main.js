// ==========================================================
// Точка входа. Здесь — только загрузка приложения и привязка
// глобальных обработчиков; вся логика живёт в модулях.
//
// core/     — инфраструктура: config, api, dom, format, modal, toast
// domain/   — состояние приложения: store, state-loader
// ui/       — интерфейс:
//   boards     — выбор/создание досок
//   board      — рендер колонок и карточек, drag&drop
//   task-card  — карточка + контекстное меню (ПКМ)
//   task-modal — модалка задачи (подзадачи, файлы, комментарии)
//   state-loader — загрузка состояния доски (domain/)
//   calendar   — панель календаря
//   auth       — вход, регистрация и текущая учётная запись
//   users      — панель пользователей и ролей (для администратора)
//   project-drawer  — панель проекта: обзор, обновления, документы
// ==========================================================

import { byId } from "../core/dom.js";
import { renderIcons } from "../core/icons.js";
import {
  boards, currentBoardId, onlyMine,
  setCurrentUser, setCurrentBoardId, setSearchQuery, setOnlyMine,
} from "../domain/store.js";
import { API } from "../core/api.js";
import { showToast } from "../core/toast.js";
import { bindModalEscape, isModalOpen } from "../core/modal.js";
import { bindFileLightbox } from "../core/file-preview.js";
import { fetchBoards, renderBoardTitle, bindBoards } from "./boards.js";
import { renderBoard } from "./board.js";
import { bindContextMenu } from "./task-card.js";
import { loadState } from "../domain/state-loader.js";
import { openTaskModal, bindTaskModal, openNewTaskModal } from "./task-modal.js";
import { bindCalendar } from "./calendar.js";
import { bindUsers } from "./users.js";
import {
  ensureAuthenticated, renderSessionUser, bindSessionActions, bindPasswordChange,
} from "./auth.js";
import { bindBulkMove } from "./bulk-move.js";
import { attachDatePicker, bindDatePickers } from "./date-picker.js";
import { applyTheme, bindTheme, currentTheme } from "./theme.js";
import { bindProjectDrawer } from "./project-drawer.js";
import { bindCommandPalette } from "./command-palette.js";
import { bindBackups } from "./backups.js";
import { bindTaskFilters, persistTaskFilterSelection } from "./filters.js";
import { initPriorityPickers } from "./priority-picker.js";
import { initSelectPickers } from "./select-picker.js";
import { bindMobileShell } from "./mobile-shell.js";

async function boot() {
  renderIcons();
  // Все выпадающие списки задачи — один компонент: одинаковые
  // кнопка, значок, меню, клавиатура и тема.
  initSelectPickers([
    // Статусы: показываем текущее число колонок целиком, новые — в прокрутке.
    { id: "tm-column", limitToInitialOptions: true },
    // Исполнителей может быть много — ищем по имени прямо в меню.
    { id: "tm-assignee", searchable: true },
    "tm-recurrence", "tm-template-select",
    // Тема — компактный селект: меню по ширине селектора, без запаса 180px.
    { id: "theme-select", minWidth: 0 },
    // Фильтры, массовый перенос и роли — тот же компонент.
    { id: "task-filter-assignee", searchable: true },
    "task-filter-due", "saved-view-select",
    "bm-tag", "bm-board", "bm-column",
    "user-new-role",
  ]);
  // Выбор приоритета рисуем штампом, как на карточках.
  initPriorityPickers();
  // Тему применяет ещё inline-скрипт в index.html (чтобы не мигало), но
  // здесь повторяем: если в localStorage лежало устаревшее значение темы,
  // атрибут нормализуется к доступной теме.
  applyTheme(currentTheme());
  let user;
  try {
    user = await ensureAuthenticated();
  } catch (e) {
    showToast("Сервер недоступен. Запустите server.py или desktop.py.");
    return;
  }
  // Показан экран входа: доска останется пустой до перезагрузки после входа.
  if (!user) return;
  setCurrentUser(user);
  renderSessionUser();
  try {
    await fetchBoards();
  } catch (e) {
    showToast("Сервер недоступен. Запустите server.py или desktop.py.");
    return;
  }
  if (boards.length === 0) {
    // Сервер засеивает доску при первом запуске, поэтому пустой список
    // означает проблему в БД — сообщаем, а не оставляем пустой экран.
    showToast("Досок нет: возможно, база данных повреждена. Подробности — в консоли (F12).");
    console.error("[QuestLog] Список досок пуст после загрузки с сервера.");
    return;
  }
  // Сохранённой доски нет или она исчезла — берём первую
  if (!currentBoardId || !boards.find(b => b.id === currentBoardId)) {
    setCurrentBoardId(boards[0].id);
  }
  renderBoardTitle();
  await loadState();
  bindGlobalEvents();
}

// ------------------------------------------------------------
// Запуск приложения с явным отчётом об ошибке.
//
// boot() — async, а обработчик DOMContentLoaded не умеет ловить
// reject: без .catch() любая ошибка (даже SyntaxError в одном
// из модулей графа) тихо превращает страницу в пустую доску без
// единой строчки в консоли. Поэтому логируем её сами.
// ------------------------------------------------------------
function startApp() {
  boot().catch(e => {
    console.error("[QuestLog] Не удалось запустить приложение:", e);
    showToast(`Не удалось загрузить доску: ${e.message || "неизвестная ошибка"}`);
  });
}


function bindGlobalEvents() {
  bindMobileShell();

  // Поиск
  byId("search-input").addEventListener("input", e => {
    setSearchQuery(e.target.value);
    persistTaskFilterSelection();
    renderBoard();
  });

  // Фильтр «Мои задачи»
  const myTasksBtn = byId("my-tasks-btn");
  myTasksBtn.addEventListener("click", () => {
    setOnlyMine(!onlyMine);
    myTasksBtn.classList.toggle("toggle-active", onlyMine);
    persistTaskFilterSelection();
    renderBoard();
  });

  // Горячие клавиши: "/" — фокус поиска, N — новая задача, Alt+M — фильтр «Мои задачи»
  document.addEventListener("keydown", e => {
    const target = e.target;
    const isTyping = target && (
      target.tagName === "INPUT" || target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" || target.isContentEditable
    );
    // В палитре буква не должна оборачиваться буквой «т» (русская
    // раскладка): привычные «создать задачу» и фильтр там неуместны.
    const inPalette = Boolean(document.activeElement && document.activeElement.closest("#palette-modal"));
    if (e.key === "/" && !isTyping && !isModalOpen()) {
      e.preventDefault();
      byId("search-input").focus();
    } else if ((e.key === "n" || e.key === "N" || e.key === "т" || e.key === "Т") && !isTyping && !isModalOpen() && !inPalette) {
      e.preventDefault();
      createAndOpenTask();
    } else if (e.altKey && (e.key === "m" || e.key === "M" || e.key === "ь" || e.key === "Ь")) {
      e.preventDefault();
      myTasksBtn.click();
    }
  });

  byId("new-task-btn").addEventListener("click", createAndOpenTask);

  bindModalEscape();
  bindContextMenu();
  bindTaskModal();
  bindCalendar();
  bindUsers();
  bindSessionActions();
  bindPasswordChange();
  bindBoards();
  bindBulkMove();
  bindTheme();
  bindProjectDrawer();
  bindCommandPalette();
  bindBackups();
  bindTaskFilters(renderBoard);
  // Просмотрщик файлов общий для вложений задачи и документов проекта.
  bindFileLightbox();
  showAppVersion();

  // Тематический выбор даты вместо нативного календаря браузера.
  bindDatePickers();
  attachDatePicker(byId("tm-due"));
  attachDatePicker(byId("cm-due"));
  attachDatePicker(byId("update-date"));
}

// Номер сборки в подвале и тихая проверка обновления. Номер нужен, чтобы
// по разговору «у меня не так» было видно, какая версия запущена: у .exe
// и запуска из исходников статика разная. Проверка — один запрос на
// сервер, ответ он кэширует на несколько часов; без сети приложение
// работает как обычно, просто без подсказки.
function showAppVersion() {
  const slot = byId("app-version");
  if (!slot) return;
  API.get("/api/health")
    .then((info) => {
      if (!info || !info.version) return;
      slot.textContent = " " + info.version;
      return API.get("/api/update");
    })
    .then((update) => {
      if (!update || !update.available || !update.url) return;
      const link = document.createElement("a");
      link.className = "footer-update";
      link.href = update.url;
      link.target = "_blank";
      link.rel = "noopener";
      link.title = "Открыть страницу релиза";
      link.textContent = "→ " + update.latest;
      slot.appendChild(link);
    })
    .catch(() => { /* версия не обязана мешать работе */ });
}

// ------------------------------------------------------------
// Новая задача — открывает форму создания. Запись в БД создаётся
// одним POST-запросом по кнопке «Создать» (см. task-modal.js),
// поэтому случайный клик больше не оставляет пустых «Новых задач»
// на доске. Исполнитель по умолчанию — текущий пользователь, иначе
// при включённом фильтре «Мои задачи» карточка была бы невидимой.
// ------------------------------------------------------------
export async function createAndOpenTask() {
  await openNewTaskModal();
}

// Обратный вызов для tray-приложения (desktop.py)
window.TaskBoard = {
  openQuickAdd() { createAndOpenTask(); },
};
document.addEventListener("DOMContentLoaded", startApp);
