// ==========================================================
// Вход, регистрация и текущая учётная запись.
//
// Пока сессии нет, поверх приложения показывается экран входа:
// доска в этот момент ещё не загружена, поэтому закрытые данные
// не мелькают под формой. Первый запуск сразу открывает регистрацию —
// первый аккаунт становится администратором.
// ==========================================================

import { API } from "../core/api.js";
import { byId } from "../core/dom.js";
import { hideModal, showModal } from "../core/modal.js";
import { showToast } from "../core/toast.js";
import { currentUser, isAdmin } from "../domain/store.js";

let mode = "login";
let needsSetup = false;
let bound = false;

function setError(slotId, message) {
  const slot = byId(slotId);
  slot.textContent = message || "";
  slot.hidden = !message;
}

function setNotice(message) {
  const slot = byId("auth-notice");
  slot.textContent = message || "";
  slot.hidden = !message;
}

function applyMode() {
  const registering = mode === "register";
  byId("auth-sub").textContent = registering
    ? needsSetup
      ? "Создайте учётную запись администратора"
      : "Заявка на доступ"
    : "Вход в приложение";
  byId("auth-name-field").hidden = !registering;
  byId("auth-password").setAttribute(
    "autocomplete",
    registering ? "new-password" : "current-password",
  );
  byId("auth-submit").textContent = registering
    ? needsSetup
      ? "Создать аккаунт"
      : "Отправить заявку"
    : "Войти";
  byId("auth-switch").textContent = registering
    ? "У меня уже есть аккаунт"
    : "Запросить доступ";
  byId("auth-switch").hidden = needsSetup;
  setError("auth-error", "");
  setNotice("");
}

async function submit(event) {
  event.preventDefault();
  const button = byId("auth-submit");
  const email = byId("auth-email").value.trim();
  const password = byId("auth-password").value;
  const name = byId("auth-name").value.trim();
  const registering = mode === "register";
  button.disabled = true;
  setError("auth-error", "");
  setNotice("");
  try {
    const result = await API.post(
      registering ? "/api/auth/register" : "/api/auth/login",
      registering ? { name, email, password } : { email, password },
    );
    if (registering && result && result.pending) {
      // Сессии ещё нет: администратор подтвердит заявку, и только тогда
      // выбранный здесь пароль пустит в приложение.
      mode = "login";
      applyMode();
      byId("auth-email").value = email;
      byId("auth-password").value = "";
      setNotice(
        "Заявка отправлена. Администратор подтвердит доступ — после этого можно войти с этим паролем.",
      );
      byId("auth-password").focus();
      return;
    }
    // Перезагрузка начинает приложение уже с сессией: так нет второго пути
    // инициализации, который мог бы разойтись с обычным запуском.
    window.location.reload();
  } catch (error) {
    setError("auth-error", error.message || "Не удалось войти");
  } finally {
    button.disabled = false;
  }
}

function bind() {
  if (bound) return;
  bound = true;
  byId("auth-form").addEventListener("submit", submit);
  byId("auth-switch").addEventListener("click", () => {
    mode = mode === "register" ? "login" : "register";
    applyMode();
  });
}

// Возвращает вошедшего пользователя или null, показав экран входа.
export async function ensureAuthenticated() {
  const status = await API.get("/api/auth/status");
  if (status.authenticated) return status.user;
  needsSetup = Boolean(status.needs_setup);
  mode = needsSetup ? "register" : "login";
  bind();
  applyMode();
  byId("auth-screen").hidden = false;
  byId("auth-email").focus();
  return null;
}

// Имя в подвале и кнопки, доступные только администратору.
export function renderSessionUser() {
  byId("current-user-name").textContent = currentUser ? currentUser.name : "";
  const admin = isAdmin();
  byId("manage-users-btn").hidden = !admin;
  byId("backup-open-btn").hidden = !admin;
}

async function submitPasswordChange(event) {
  event.preventDefault();
  const next = byId("password-new").value;
  if (next !== byId("password-repeat").value) {
    setError("password-error", "Новые пароли не совпадают");
    return;
  }
  const button = byId("password-submit");
  button.disabled = true;
  setError("password-error", "");
  try {
    await API.post("/api/auth/password", {
      current_password: byId("password-current").value,
      new_password: next,
    });
    byId("password-form").reset();
    hideModal("password-modal");
    showToast("Пароль изменён; другие сеансы закрыты");
  } catch (error) {
    setError("password-error", error.message || "Не удалось сменить пароль");
  } finally {
    button.disabled = false;
  }
}

export function bindPasswordChange() {
  byId("change-password-btn").addEventListener("click", () => {
    byId("password-form").reset();
    setError("password-error", "");
    showModal("password-modal");
    setTimeout(() => byId("password-current").focus(), 30);
  });
  byId("password-form").addEventListener("submit", submitPasswordChange);
}

export function bindSessionActions() {
  byId("logout-btn").addEventListener("click", async () => {
    try {
      await API.post("/api/auth/logout", {});
    } catch (error) {
      // Выход не должен зависеть от ответа сервера: cookie всё равно
      // снимется этим же запросом, если он дошёл.
    }
    window.location.reload();
  });
}
