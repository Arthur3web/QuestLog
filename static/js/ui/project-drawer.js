// ==========================================================
// Панель проекта: описание, обновления и документы доски.
//
// Доска остаётся чистой — здесь просто компактная панель справа,
// как панель календаря, поверх рабочего пространства с колонками.
// Открывается кликом по названию доски в шапке.
//
// Вкладки «Обновления» и «Документы» живут в своих модулях
// (project-updates.js, project-docs.js): здесь — оболочка, загрузка
// данных проекта и вкладка «Обзор».
// ==========================================================

import { API } from "../core/api.js";
import { byId } from "../core/dom.js";
import { showToast } from "../core/toast.js";
import { copyText } from "../core/clipboard.js";
import { downloadFile } from "../core/download.js";
import { confirmDialog, isModalOpen } from "../core/modal.js";
import {
  boards, currentBoardId, canManageBoard, isPersonal,
} from "../domain/store.js";
import { onStateLoaded } from "../domain/state-loader.js";
import { currentBoard, renameBoard, updateBoardArchive } from "./boards.js";
import { availableThemes, currentTheme } from "./theme.js";
import { renderProjectUpdates, bindProjectUpdates } from "./project-updates.js";
import { renderProjectEvents, bindProjectEvents } from "./project-events.js";
import { renderProjectDocs, bindProjectDocs } from "./project-docs.js";

const TABS = ["overview", "updates", "events", "docs"];

let drawerOpen = false;
let drawerReturnFocus = null;
let activeTab = "overview";
let projectData = null; // {project, updates, documents}

export function isProjectDrawerOpen() {
  return drawerOpen;
}

// ------------------------------------------------------------
// Загрузка данных проекта
// ------------------------------------------------------------
async function loadProject() {
  if (!currentBoardId) return null;
  const [project, boardAccess] = await Promise.all([
    API.get(`/api/boards/${currentBoardId}/project`),
    isPersonal()
      ? Promise.resolve(null)
      : API.get(`/api/boards/${currentBoardId}/members`),
  ]);
  return { ...project, boardAccess };
}

// Что передаём вкладкам: доску, данные и способ перечитать их после правки.
function paneContext() {
  return { boardId: currentBoardId, data: projectData, reload: renderProject };
}

function setBusy(busy) {
  byId("project-body").setAttribute("aria-busy", busy ? "true" : "false");
  byId("project-load-error").hidden = busy || Boolean(projectData);
}

export async function renderProject() {
  if (!drawerOpen || !currentBoardId) return;
  const previous = projectData;
  // При смене доски прошлые данные показывать нельзя — это проект №1,
  // а открыта панель проекта №2.
  const sameBoard = previous && previous.project.id === currentBoardId;
  projectData = sameBoard ? previous : null;
  setBusy(true);

  try {
    projectData = await loadProject();
  } catch (error) {
    console.error("[QuestLog] Не удалось загрузить данные проекта:", error);
    setBusy(false);
    byId("project-load-error-message").textContent =
      `Не удалось загрузить данные проекта: ${error.message || error}`;
    byId("project-load-error").hidden = false;
    return;
  }
  if (!projectData || !drawerOpen) return;

  renderHeader();
  renderOverview();
  renderActiveTab();
  setBusy(false);
}

// ------------------------------------------------------------
// Обзор: название, описание, публичный доступ
// ------------------------------------------------------------
function renderHeader() {
  const project = projectData.project;
  byId("project-drawer-title").textContent = project.name;
  const counts = [];
  if (projectData.updates.length) counts.push(`обновлений: ${projectData.updates.length}`);
  if (projectData.documents.length) counts.push(`документов: ${projectData.documents.length}`);
  byId("project-drawer-sub").textContent = counts.join(" · ");
}

// Вкладка перерисовывается по общему правилу — и при открытии панели,
// и при переключении, и после перезагрузки содержимого.
function renderActiveTab() {
  if (!projectData) return;
  const ctx = paneContext();
  if (activeTab === "updates") renderProjectUpdates(byId("pane-updates"), ctx);
  if (activeTab === "events") renderProjectEvents(byId("pane-events"), ctx);
  if (activeTab === "docs") renderProjectDocs(byId("pane-docs"), ctx);
}

// Абсолютный URL строим из адреса приложения: в режиме окна он один,
// в браузере — другой, а путь от сервера одинаковый.
function publicShareUrl(token) {
  return token ? `${window.location.origin}/public/docs/${token}` : "";
}

function showShareLink(token) {
  const field = byId("project-share-url");
  field.dataset.token = token || "";
  field.value = publicShareUrl(token);
}

function renderOverview() {
  const project = projectData.project;
  byId("project-public-access").hidden = isPersonal();
  byId("project-board-access").hidden = isPersonal();

  // Ссылки на досье и на отчёт. Обе — обычные <a>, а не window.open:
  // браузер сам откроет их в новой вкладке, и это работает внутри окна
  // приложения. Тему отчёту передаём явно: страница выбрать её не умеет.
  const theme = availableThemes().includes(currentTheme()) ? currentTheme() : "";
  byId("project-dossier-open").href = `/api/boards/${project.id}/dossier`;
  byId("project-report-open").href =
    `/api/boards/${project.id}/report.html` + (theme ? `?theme=${encodeURIComponent(theme)}` : "");

  const nameInput = byId("project-name");
  nameInput.readOnly = !canManageBoard(currentBoard());
  if (document.activeElement !== nameInput) nameInput.value = project.name;
  updateNameSaveState();

  const desc = byId("project-desc");
  desc.readOnly = !canManageBoard(currentBoard());
  if (document.activeElement !== desc) desc.value = project.description;
  updateDescSaveState();

  // Публичная ссылка выкладывает документацию наружу; ей управляет
  // владелец доски или администратор.
  const canManage = canManageBoard(currentBoard());
  if (!isPersonal()) {
    document.querySelectorAll('input[name="project-access"]').forEach((radio) => {
      radio.checked = radio.value === (project.docs_public ? "public" : "private");
      radio.disabled = !canManage;
    });
    byId("project-access-note").hidden = canManage;
    byId("project-access-note").textContent =
      "Публичную ссылку может включать владелец доски или администратор.";
  }

  const boardAdminActions = byId("project-board-admin");
  boardAdminActions.hidden = !canManage;
  if (canManage) {
    const activeBoardCount = boards.filter(board => !board.archived).length;
    byId("project-board-archive").disabled = activeBoardCount <= 1;
    byId("project-board-archive-note").hidden = activeBoardCount > 1;
  }
  renderArchivedBoards();

  if (!isPersonal()) renderBoardAccess();
  byId("project-share").hidden = !project.docs_public;
  if (project.docs_public && byId("project-share-url").dataset.token !== (project.public_token || "")) {
    showShareLink(project.public_token);
  }
}

export function renderArchivedBoards() {
  const block = byId("project-archived-boards");
  const list = byId("project-archived-list");
  if (!block || !list) return;
  const archivedBoards = boards.filter(board => board.archived && canManageBoard(board));
  block.hidden = archivedBoards.length === 0;
  list.replaceChildren();
  archivedBoards.forEach(board => {
    const item = document.createElement("li");
    item.className = "project-board-member";
    const name = document.createElement("span");
    name.className = "project-archived-name";
    name.title = board.name;
    name.textContent = board.name;
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "btn-secondary project-archived-restore";
    restore.dataset.restoreBoardId = String(board.id);
    restore.textContent = "Вернуть";
    restore.title = `Восстановить доску «${board.name}»`;
    restore.setAttribute("aria-label", restore.title);
    item.append(name, restore);
    list.appendChild(item);
  });
}

function renderBoardAccess() {
  const project = projectData.project;
  const access = projectData.boardAccess;
  const block = byId("project-board-access");
  block.hidden = false;
  const controls = byId("project-invite-controls");
  const membersList = byId("project-board-members");
  membersList.replaceChildren();

  if (project.visibility === "shared") {
    byId("project-board-access-summary").textContent =
      "Эта доска общая: доступ есть у всех подтверждённых пользователей QuestLog.";
    controls.hidden = true;
    membersList.hidden = true;
    return;
  }

  byId("project-board-access-summary").textContent =
    "Доступ есть у владельца и пользователей, присоединившихся по приглашению.";
  controls.hidden = !access.can_manage;
  membersList.hidden = false;
  byId("project-invite-revoke").hidden = !access.can_manage || !access.invite_expires_at;
  byId("project-invite-status").textContent = access.invite_expires_at
    ? `Активная ссылка действует до ${new Date(access.invite_expires_at).toLocaleString()}. Создание новой ссылки отзовёт предыдущую.`
    : "Активной ссылки-приглашения нет.";
  byId("project-invite-url-wrap").hidden = true;
  byId("project-invite-url").value = "";

  access.members.forEach((member) => {
    const item = document.createElement("li");
    item.className = "project-board-member";
    const name = document.createElement("span");
    name.textContent = member.is_owner ? `${member.name} — владелец` : member.name;
    item.appendChild(name);
    if (access.can_manage && !member.is_owner) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "project-member-remove";
      remove.textContent = "Убрать";
      remove.setAttribute("aria-label", `Убрать ${member.name} с доски`);
      remove.addEventListener("click", async () => {
        const confirmed = await confirmDialog(
          `Убрать «${member.name}» с этой доски?`,
          { title: "Убрать участника", okLabel: "Убрать", danger: true },
        );
        if (!confirmed) return;
        try {
          await API.del(`/api/boards/${currentBoardId}/members/${member.id}`);
          await renderProject();
          showToast("Доступ к доске отозван");
        } catch (error) {
          showToast(`Не удалось убрать участника: ${error.message || error}`);
        }
      });
      item.appendChild(remove);
    }
    membersList.appendChild(item);
  });
}

function updateNameSaveState() {
  const board = currentBoard();
  const input = byId("project-name");
  const btn = byId("project-name-save");
  if (!board || !input || !btn) return;
  btn.disabled = !canManageBoard(board) || input.value.trim() === "" || input.value.trim() === board.name;
}

function updateDescSaveState() {
  const desc = byId("project-desc");
  const btn = byId("project-desc-save");
  if (!desc || !btn) return;
  const saved = projectData ? projectData.project.description : "";
  btn.disabled = !canManageBoard(currentBoard()) || desc.value === saved;
}

function flashSavedHint(text) {
  const hint = byId("project-desc-hint");
  hint.textContent = text;
  clearTimeout(flashSavedHint.timer);
  flashSavedHint.timer = setTimeout(() => { hint.textContent = ""; }, 2500);
}

async function saveDescription() {
  const desc = byId("project-desc");
  const btn = byId("project-desc-save");
  btn.disabled = true;
  try {
    await API.put(`/api/boards/${currentBoardId}`, { description: desc.value });
    if (projectData) projectData.project.description = desc.value;
    updateDescSaveState();
    flashSavedHint("Сохранено");
  } catch (e) {
    showToast(e.message || "Не удалось сохранить описание");
    btn.disabled = false;
  }
}

async function applyAccess(isPublic, chosenRadio) {
  const radios = Array.from(document.querySelectorAll('input[name="project-access"]'));
  try {
    const result = await API.put(`/api/boards/${currentBoardId}/sharing`, { is_public: isPublic });
    if (projectData) {
      projectData.project.docs_public = result.docs_public;
      projectData.project.public_token = result.public_token;
    }
    byId("project-share").hidden = !result.docs_public;
    if (result.docs_public) showShareLink(result.public_token);
    showToast(result.docs_public ? "Документация доступна по ссылке" : "Доступ закрыт");
  } catch (e) {
    // Переключатель вернулся не туда — возвращаем как было.
    radios.forEach(r => { r.checked = r === chosenRadio; });
    showToast(`Не удалось изменить доступ: ${e.message || e}`);
  }
}

async function copyShareLink() {
  const field = byId("project-share-url");
  showToast(await copyText(field.value) ? "Ссылка скопирована" : "Скопируйте ссылку вручную");
}

// ------------------------------------------------------------
// Открытие и закрытие
// ------------------------------------------------------------
function setTab(tab) {
  activeTab = TABS.includes(tab) ? tab : "overview";
  byId("project-tabs").querySelectorAll(".project-tab").forEach((button) => {
    const active = button.dataset.projectTab === activeTab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
    // В дереве вкладок фокусируется только активная — иначе Tab
    // прошёл бы по всем трём подряд.
    button.tabIndex = active ? 0 : -1;
  });
  TABS.forEach(name => {
    byId(`pane-${name}`).hidden = name !== activeTab;
  });
  renderActiveTab();
}

export function openProjectDrawer(tab) {
  if (!currentBoardId) return;
  const wasOpen = drawerOpen;
  if (!wasOpen) drawerReturnFocus = document.activeElement;
  drawerOpen = true;
  const overlay = byId("project-overlay");
  overlay.hidden = false;
  requestAnimationFrame(() => overlay.classList.add("open"));
  const drawer = byId("project-drawer");
  drawer.inert = false;
  drawer.classList.add("open");
  drawer.setAttribute("aria-hidden", "false");
  byId("project-open-btn").setAttribute("aria-expanded", "true");
  if (tab) setTab(tab);
  if (!wasOpen) setTab(activeTab);
  renderProject();
  if (!wasOpen) byId(`project-tab-${activeTab}`).focus();
}

function toggleProjectDrawer() {
  if (drawerOpen) closeProjectDrawer();
  else openProjectDrawer();
}

export function closeProjectDrawer() {
  if (!drawerOpen) return;
  drawerOpen = false;
  const drawer = byId("project-drawer");
  drawer.classList.remove("open");
  drawer.setAttribute("aria-hidden", "true");
  drawer.inert = true;
  byId("project-open-btn").setAttribute("aria-expanded", "false");
  const overlay = byId("project-overlay");
  overlay.classList.remove("open");
  setTimeout(() => {
    if (!drawerOpen) overlay.hidden = true;
  }, 220);
  if (drawerReturnFocus && drawerReturnFocus.isConnected) {
    drawerReturnFocus.focus();
  }
  drawerReturnFocus = null;
}

// ------------------------------------------------------------
// Привязка событий (один раз на старте)
// ------------------------------------------------------------
export function bindProjectDrawer() {
  // Название обозначает текущую доску; отдельная кнопка явно открывает
  // информацию о проекте.
  byId("project-open-btn").addEventListener("click", toggleProjectDrawer);

  byId("project-close").addEventListener("click", closeProjectDrawer);
  byId("project-overlay").addEventListener("click", closeProjectDrawer);
  byId("project-retry").addEventListener("click", renderProject);

  const tabs = byId("project-tabs");
  tabs.addEventListener("click", e => {
    const button = e.target.closest(".project-tab");
    if (button) setTab(button.dataset.projectTab);
  });
  // Полный ARIA-паттерн вкладок: стрелки и Home/End переключают раздел
  // (автоматическая активация — содержимое локальное, грузить нечего).
  tabs.addEventListener("keydown", (e) => {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const buttons = Array.from(tabs.querySelectorAll(".project-tab"));
    const current = buttons.indexOf(document.activeElement);
    if (current === -1) return;
    e.preventDefault();
    let next = current;
    if (e.key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
    if (e.key === "ArrowRight") next = (current + 1) % buttons.length;
    if (e.key === "Home") next = 0;
    if (e.key === "End") next = buttons.length - 1;
    setTab(buttons[next].dataset.projectTab);
    buttons[next].focus();
  });

  // Смена доски при открытой панели: содержимое надо перечитать.
  onStateLoaded(() => {
    if (drawerOpen) renderProject();
  });

  document.addEventListener("keydown", e => {
    if (e.key === "Tab" && drawerOpen && !isModalOpen()) {
      const focusable = [...byId("project-drawer").querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )].filter(element => element.getClientRects().length > 0);
      if (focusable.length) {
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && (document.activeElement === first || !byId("project-drawer").contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !byId("project-drawer").contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    // Esc ловим в фазе захвата: обработчик модалок (core/modal.js) стоит
    // раньше и закрывает верхнее окно синхронно. К моменту, когда до нашего
    // обработчика дойдёт всплытие, стек модалок уже пуст — и панель закрылась
    // бы вместе с превью файла. В capture-фазе мы ещё видим исходное
    // состояние и уступаем Escape тому, что лежит поверх.
    if (e.key === "Escape" && drawerOpen && !isModalOpen()) closeProjectDrawer();
  }, true);

  // ---- Обзор ----
  byId("project-name").addEventListener("input", updateNameSaveState);
  byId("project-name").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); byId("project-name-save").click(); }
  });
  byId("project-name-save").addEventListener("click", async () => {
    try {
      await renameBoard(byId("project-name").value);
      const name = currentBoard() ? currentBoard().name : "";
      if (projectData) projectData.project.name = name;
      byId("project-drawer-title").textContent = name;
      renderHeader();
      updateNameSaveState();
    } catch (e) {
      showToast(`Не удалось переименовать проект: ${e.message || e}`);
      updateNameSaveState();
    }
  });

  byId("project-desc").addEventListener("input", () => {
    updateDescSaveState();
    byId("project-desc-hint").textContent = "";
  });
  byId("project-desc").addEventListener("keydown", e => {
    // Ctrl/Cmd+Enter — привычное сочетание для сохранения длинного текста.
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); saveDescription(); }
  });
  byId("project-desc-save").addEventListener("click", saveDescription);

  document.querySelectorAll('input[name="project-access"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      if (radio.checked) applyAccess(radio.value === "public", radio);
    });
  });
  byId("project-share-copy").addEventListener("click", copyShareLink);
  byId("project-invite-create").addEventListener("click", async () => {
    const button = byId("project-invite-create");
    button.disabled = true;
    try {
      const result = await API.post(`/api/boards/${currentBoardId}/invites`, {});
      byId("project-invite-url").value = result.invite_url;
      byId("project-invite-url-wrap").hidden = false;
      byId("project-invite-revoke").hidden = false;
      byId("project-invite-status").textContent =
        `Ссылка действует до ${new Date(result.expires_at).toLocaleString()}. Скопируйте её сейчас: повторно показать ссылку нельзя.`;
      showToast("Ссылка-приглашение создана");
    } catch (error) {
      showToast(`Не удалось создать приглашение: ${error.message || error}`);
    } finally {
      button.disabled = false;
    }
  });
  byId("project-invite-copy").addEventListener("click", async () => {
    const copied = await copyText(byId("project-invite-url").value);
    showToast(copied ? "Ссылка-приглашение скопирована" : "Скопируйте ссылку вручную");
  });
  byId("project-invite-revoke").addEventListener("click", async () => {
    try {
      await API.del(`/api/boards/${currentBoardId}/invites`);
      await renderProject();
      showToast("Ссылка-приглашение отозвана");
    } catch (error) {
      showToast(`Не удалось отозвать ссылку: ${error.message || error}`);
    }
  });
  byId("project-board-archive").addEventListener("click", () => {
    updateBoardArchive(currentBoardId, true);
  });
  byId("project-archived-list").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-restore-board-id]");
    if (!button) return;
    const list = byId("project-archived-list");
    const buttons = [...list.querySelectorAll("[data-restore-board-id]")];
    const index = buttons.indexOf(button);
    const restored = await updateBoardArchive(Number(button.dataset.restoreBoardId), false);
    if (!restored) return;
    renderOverview();
    const remaining = [...list.querySelectorAll("[data-restore-board-id]")];
    if (remaining.length) {
      remaining[Math.min(index, remaining.length - 1)].focus();
    } else if (!byId("project-board-admin").hidden && !byId("project-board-archive").disabled) {
      byId("project-board-archive").focus();
    } else {
      byId("project-tab-overview").focus();
    }
  });

  bindProjectUpdates();
  bindProjectEvents();
  bindProjectDocs();

  // «Отдать досье»: архив собирается на сервере, и нажатие должно быть
  // видно сразу. Обычная <a download> при отказе молчит — браузер уходит
  // на страницу ошибки, а окно приложения ничего не делает. Поэтому качаем
  // сами и говорим словами, что получилось.
  byId("project-dossier-open").addEventListener("click", (event) => {
    event.preventDefault();
    const link = event.currentTarget;
    // Пока данные проекта не загрузились, в href стоит «#»: качать нечего.
    if (!(link.getAttribute("href") || "").includes("/dossier")) {
      showToast("Проект ещё загружается — попробуйте через секунду");
      return;
    }
    downloadFile(link.href, {
      busy: link,
      pending: "Готовим досье…",
      success: "Досье скачано",
    });
  });
}