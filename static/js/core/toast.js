// ==========================================================
// Всплывающие уведомления внизу экрана.
//
// Уведомление может нести одно действие («Отменить»): пока оно
// висит, быструю правку можно вернуть одним нажатием. Кнопка
// живёт внутри тоста и исчезает вместе с ним.
// ==========================================================

import { byId } from "./dom.js";

const DEFAULT_DURATION = 2500;
const ACTION_DURATION = 5000;

let toastTimer;
let toastAction = null;

function hide() {
  const toast = byId("toast");
  if (!toast) return;
  toast.classList.add("hidden");
  toastAction = null;
}

export function hideToast() {
  clearTimeout(toastTimer);
  hide();
}

export function showToast(msg, { actionLabel = "", onAction = null } = {}) {
  const toast = byId("toast");
  if (!toast) return;
  toast.textContent = "";
  toastAction = null;

  const text = document.createElement("span");
  text.className = "toast-message";
  text.textContent = msg;
  toast.appendChild(text);

  const hasAction = Boolean(actionLabel) && typeof onAction === "function";
  if (hasAction) {
    const action = onAction;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "toast-action";
    button.textContent = actionLabel;
    toastAction = action;
    button.addEventListener("click", () => {
      // Повторный клик по уже скрытой кнопке ничего не отменяет.
      if (toastAction !== action) return;
      hideToast();
      Promise.resolve(action()).catch((error) => {
        console.error("[QuestLog] Не удалось выполнить действие тоста:", error);
      });
    });
    toast.appendChild(button);
  }

  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hide, hasAction ? ACTION_DURATION : DEFAULT_DURATION);
}
