// ==========================================================
// Панель пользователей: заявки, роли, отключение, пароли и удаление.
//
// Новые учётные записи появляются здесь как заявки: до подтверждения
// администратором войти нельзя. Открывается только администратором
// (кнопка скрыта остальным), а окончательное решение всё равно
// принимает сервер: здесь интерфейс, а не защита.
// ==========================================================

import { API } from "../core/api.js";
import { byId, escapeHtml, initials } from "../core/dom.js";
import { confirmDialog, showModal } from "../core/modal.js";
import { showToast } from "../core/toast.js";
import { currentUser } from "../domain/store.js";
import { loadState } from "../domain/state-loader.js";
import { destroySelect, enhanceSelect, syncSelect } from "./select-picker.js";

const ROLES = [
  ["member", "Участник"],
  ["admin", "Администратор"],
];

const PENDING_REFRESH_MS = 60_000;

function roleOptions(selected) {
  return ROLES.map(
    ([value, label]) =>
      `<option value="${value}"${value === selected ? " selected" : ""}>${label}</option>`,
  ).join("");
}

function identity(user, note = "") {
  return `
    <div class="avatar" style="background:${user.color}">${escapeHtml(initials(user.name))}</div>
    <div class="user-row-main">
      <span class="user-row-name">${escapeHtml(user.name)}${note}</span>
      <span class="user-row-email">${escapeHtml(user.email)}</span>
    </div>`;
}

function sectionTitle(text) {
  const title = document.createElement("h4");
  title.className = "users-section-title";
  title.textContent = text;
  return title;
}

// Заявка: единственное решение — подтвердить доступ или отклонить её.
function pendingBlock(user) {
  const block = document.createElement("div");
  block.className = "user-row";
  block.innerHTML = `
    ${identity(user)}
    <span class="user-state waiting">Ждёт подтверждения</span>
    <button class="btn-primary user-approve" type="button">Подтвердить</button>
    <button class="btn-secondary user-reject" type="button">Отклонить</button>
  `;

  block.querySelector(".user-approve").addEventListener("click", async () => {
    try {
      await API.post(`/api/admin/users/${user.id}/approve`, {});
    } catch (error) {
      showToast(error.message || "Не удалось подтвердить заявку");
      return;
    }
    await refresh();
    await loadState();
    showToast("Доступ подтверждён");
  });
  block.querySelector(".user-reject").addEventListener("click", async () => {
    const ok = await confirmDialog(
      `Отклонить заявку «${user.name}»? Учётная запись будет удалена.`,
      { title: "Отклонить заявку" },
    );
    if (!ok) return;
    try {
      await API.del(`/api/admin/users/${user.id}`);
    } catch (error) {
      showToast(error.message || "Не удалось отклонить заявку");
      return;
    }
    await refresh();
  });
  return block;
}

function accountBlock(user) {
  const isSelf = Boolean(currentUser && user.id === currentUser.id);
  // Свой пароль меняется кнопкой в нижней панели, поэтому у своей
  // строки сброса нет вовсе — ни кнопки, ни формы.
  const canResetPassword = !isSelf;
  const block = document.createElement("div");
  block.className = "user-block";
  block.innerHTML = `
    <div class="user-row">
      ${identity(user, isSelf ? " — это вы" : "")}
      <span class="user-state${user.is_active ? "" : " off"}">${user.is_active ? "Активен" : "Отключён"}</span>
      <select id="user-role-${user.id}" class="user-role-select" aria-label="Роль ${escapeHtml(user.name)}" ${isSelf ? "disabled" : ""}>
        ${roleOptions(user.role)}
      </select>
      ${isSelf ? "" : `<button class="btn-secondary user-toggle" type="button">${user.is_active ? "Отключить" : "Включить"}</button>`}
      ${canResetPassword ? '<button class="btn-secondary user-reset" type="button">Пароль</button>' : ""}
      ${isSelf ? "" : `<button class="btn-delete user-delete" type="button" title="Удалить" aria-label="Удалить ${escapeHtml(user.name)}">Удалить</button>`}
    </div>
    ${canResetPassword ? `
    <form class="user-password-form" hidden>
      <input type="password" minlength="8" maxlength="200" placeholder="Новый пароль"
             autocomplete="new-password" required>
      <button class="btn-primary" type="submit">Сохранить</button>
      <button class="btn-secondary" type="button" data-cancel>Отмена</button>
    </form>` : ""}
  `;

  const roleSelect = block.querySelector(".user-role-select");
  enhanceSelect(roleSelect);
  roleSelect.addEventListener("change", event => {
    saveUser(user, { role: event.target.value });
  });
  const toggleButton = block.querySelector(".user-toggle");
  if (toggleButton) {
    toggleButton.addEventListener("click", () => {
      saveUser(user, { is_active: !user.is_active });
    });
  }
  const deleteButton = block.querySelector(".user-delete");
  if (deleteButton) {
    deleteButton.addEventListener("click", async () => {
      const ok = await confirmDialog(
        `Удалить пользователя «${user.name}»? Его задачи останутся без исполнителя, история — без автора.`,
        { title: "Удалить пользователя" },
      );
      if (!ok) return;
      try {
        await API.del(`/api/admin/users/${user.id}`);
      } catch (error) {
        showToast(error.message || "Не удалось удалить пользователя");
        return;
      }
      await refresh();
    });
  }

  if (canResetPassword) {
    const passwordForm = block.querySelector(".user-password-form");
    const passwordInput = passwordForm.querySelector("input");
    block.querySelector(".user-reset").addEventListener("click", () => {
      passwordForm.hidden = !passwordForm.hidden;
      if (!passwordForm.hidden) passwordInput.focus();
    });
    passwordForm.querySelector("[data-cancel]").addEventListener("click", () => {
      passwordForm.hidden = true;
      passwordInput.value = "";
    });
    passwordForm.addEventListener("submit", async event => {
      event.preventDefault();
      try {
        await API.post(`/api/admin/users/${user.id}/password`, {
          password: passwordInput.value,
        });
        passwordForm.hidden = true;
        passwordInput.value = "";
        showToast("Пароль изменён");
      } catch (error) {
        showToast(error.message || "Не удалось сменить пароль");
      }
    });
  }

  return block;
}

function renderPendingBadge(count) {
  const badge = byId("pending-users-badge");
  const button = byId("manage-users-btn");
  badge.textContent = count > 99 ? "99+" : String(count);
  badge.hidden = count === 0;
  button.title = count
    ? `Пользователи и роли — новых заявок: ${count}`
    : "Пользователи и роли";
}

async function refreshPendingUsers() {
  if (!currentUser || currentUser.role !== "admin") return;
  try {
    const status = await API.get("/api/auth/status");
    renderPendingBadge(status.pending_users || 0);
  } catch (error) {
    // Счётчик — только подсказка: при сбое сети оставляем прежнее значение.
  }
}

function renderList(users) {
  const list = byId("users-list");
  list.querySelectorAll(".user-role-select").forEach(destroySelect);
  list.innerHTML = "";
  const pending = users.filter(user => user.is_pending);
  const approved = users.filter(user => !user.is_pending);
  renderPendingBadge(pending.length);
  if (pending.length) {
    list.appendChild(sectionTitle(`Заявки на доступ (${pending.length})`));
    pending.forEach(user => list.appendChild(pendingBlock(user)));
    list.appendChild(sectionTitle("Учётные записи"));
  }
  approved.forEach(user => list.appendChild(accountBlock(user)));
}

async function refresh() {
  const users = await API.get("/api/admin/users");
  renderList(users);
}

async function saveUser(user, fields) {
  try {
    await API.put(`/api/admin/users/${user.id}`, fields);
  } catch (error) {
    showToast(error.message || "Не удалось сохранить изменения");
    // Вернуть в select значение, которое осталось на сервере.
    await refresh();
    return;
  }
  await refresh();
  // Роль или активность могли изменить список исполнителей и права.
  await loadState();
  showToast("role" in fields ? "Роль сохранена" : "Изменения сохранены");
}

async function createUser(event) {
  event.preventDefault();
  const form = byId("user-create-form");
  const button = byId("user-create-submit");
  button.disabled = true;
  try {
    await API.post("/api/admin/users", {
      name: byId("user-new-name").value.trim(),
      email: byId("user-new-email").value.trim(),
      password: byId("user-new-password").value,
      role: byId("user-new-role").value,
    });
    form.reset();
    // form.reset() вернул select к первому пункту без сеттера value.
    syncSelect(byId("user-new-role"));
    await refresh();
    await loadState();
    showToast("Пользователь создан");
  } catch (error) {
    showToast(error.message || "Не удалось создать пользователя");
  } finally {
    button.disabled = false;
  }
}

export function bindUsers() {
  byId("manage-users-btn").addEventListener("click", async () => {
    showModal("users-modal");
    try {
      await refresh();
    } catch (error) {
      showToast(error.message || "Не удалось загрузить пользователей");
    }
  });
  byId("user-create-form").addEventListener("submit", createUser);

  if (currentUser && currentUser.role === "admin") {
    refreshPendingUsers();
    // Заявку может отправить кто угодно и когда угодно: обновляем отметку
    // по возвращении в окно и раз в минуту, не заставляя открывать панель.
    window.setInterval(refreshPendingUsers, PENDING_REFRESH_MS);
    window.addEventListener("focus", refreshPendingUsers);
  }
}
