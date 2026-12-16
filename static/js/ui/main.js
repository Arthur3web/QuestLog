// ==========================================================
// Точка входа. Здесь — только загрузка приложения и привязка
// глобальных обработчиков; вся логика живёт в модулях.
//
// core/     — инфраструктура: api, clipboard, config, dom, download,
//             file-preview, format, icons, modal, toast
// domain/   — состояние приложения: store, state-loader
// ui/       — интерфейс:
//   boards        — выбор/создание досок
//   board         — рендер колонок и карточек, drag&drop
//   task-card     — карточка + контекстное меню (ПКМ)
//   context-menu-actions — действия контекстного меню
//   task-modal    — модалка задачи (подзадачи, файлы, комментарии)
//   calendar      — панель календаря
//   my-day        — сводка «Мои сроки»
//   filters       — фильтры и сохранённые виды
//   bulk-move     — массовый перенос задач
//   date-picker, priority-picker, select-picker — поля выбора
//   auth          — вход, регистрация и текущая учётная запись
//   users         — панель пользователей и ролей (для администратора)
//   project-drawer — панель проекта
//   project-docs, project-events, project-updates — разделы панели
//   command-palette, backups, theme, mobile-shell — общие элементы
// ==========================================================

import { byId } from "../core/dom.js";
import { renderIcons } from "../core/icons.js";
import {
  boards, currentBoardId,
  isPersonal, setCurrentUser, setCurrentBoardId, setSearchQuery,
} from "../domain/store.js";
import { API } from "../core/api.js";
import { showToast } from "../core/toast.js";
import { bindModalEscape, isModalOpen } from "../core/modal.js";
import { bindFileLightbox } from "../core/file-preview.js";
import {
  fetchBoards, renderBoardTitle, bindBoards, switchBoard, openCreateBoardModal,
} from "./boards.js";
import { renderBoard } from "./board.js";
import { bindContextMenu } from "./task-card.js";
import { loadState } from "../domain/state-loader.js";
import { openTaskModal, bindTaskModal, openNewTaskModal } from "./task-modal.js";
import { bindCalendar } from "./calendar.js";
import { bindMyDay } from "./my-day.js";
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
import { bindNotifications } from "./notifications.js";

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
    // У всех меню ширина совпадает с соответствующим селектором.
    "theme-select",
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
  const transferNotice = sessionStorage.getItem("questlog-superadmin-transfer-notice");
  if (transferNotice) {
    sessionStorage.removeItem("questlog-superadmin-transfer-notice");
    showToast(transferNotice);
  }
  let invitedBoardId = null;
  const inviteUrl = new URL(window.location.href);
  const inviteToken = inviteUrl.searchParams.get("invite");
  if (inviteToken) {
    inviteUrl.searchParams.delete("invite");
    window.history.replaceState(
      null,
      "",
      `${inviteUrl.pathname}${inviteUrl.search}${inviteUrl.hash}`,
    );
    if (isPersonal()) {
      showToast("Ссылки-приглашения доступны только в корпоративной версии");
    } else {
      try {
        const accepted = await API.post(
          `/api/board-invites/${encodeURIComponent(inviteToken)}/accept`,
          {},
        );
        invitedBoardId = accepted.board_id;
        showToast(`Вы получили доступ к доске «${accepted.board_name}»`);
      } catch (error) {
        showToast(`Не удалось принять приглашение: ${error.message || error}`);
      }
    }
  }
  try {
    await fetchBoards();
  } catch (e) {
    showToast("Сервер недоступен. Запустите server.py или desktop.py.");
    return;
  }
  if (boards.length === 0) {
    // У пользователя может не быть доступа ни к одной приватной доске:
    // создание собственной доски остаётся доступным и без общего проекта.
    renderBoardTitle();
    bindGlobalEvents();
    showToast("У вас пока нет доступных досок. Создайте свою.");
    openCreateBoardModal();
    return;
  }
  // Сохранённой доски нет или она исчезла — берём первую
  if (invitedBoardId && boards.find(board => board.id === invitedBoardId)) {
    setCurrentBoardId(invitedBoardId);
  } else if (!currentBoardId || !boards.find(b => b.id === currentBoardId)) {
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

  // Горячие клавиши: "/" — фокус поиска, N — новая задача
  document.addEventListener("keydown", e => {
    const target = e.target;
    const isTyping = target && (
      target.tagName === "INPUT" || target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" || target.isContentEditable
    );
    // В палитре буква не должна оборачиваться буквой «т» (русская
    // раскладка): привычное «создать задачу» там неуместно.
    const inPalette = Boolean(document.activeElement && document.activeElement.closest("#palette-modal"));
    if (e.key === "/" && !isTyping && !isModalOpen()) {
      e.preventDefault();
      byId("search-input").focus();
    } else if ((e.key === "n" || e.key === "N" || e.key === "т" || e.key === "Т") && !isTyping && !isModalOpen() && !inPalette) {
      e.preventDefault();
      createAndOpenTask();
    }
  });

  byId("new-task-btn").addEventListener("click", createAndOpenTask);

  bindModalEscape();
  bindContextMenu();
  bindTaskModal();
  bindCalendar();
  bindMyDay();
  bindUsers();
  bindSessionActions();
  bindPasswordChange();
  bindBoards();
  bindBulkMove();
  bindTheme();
  bindProjectDrawer();
  bindCommandPalette();
  bindBackups();
  bindNotifications();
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
      if (isPersonal()) return;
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
// при фильтре по исполнителю карточка была бы невидимой.
// ------------------------------------------------------------
export async function createAndOpenTask() {
  await openNewTaskModal();
}

// Обратные вызовы для tray-приложения (desktop.py): новая задача и
// переход к карточке из напоминания — с переключением на её доску.
window.TaskBoard = {
  openQuickAdd() { createAndOpenTask(); },
  async openTask(taskId, boardId) {
    if (boardId) await switchBoard(boardId);
    if (boardId && currentBoardId !== boardId) return;
    await openTaskModal(taskId);
  },
};
document.addEventListener("DOMContentLoaded", startApp);
