// ==========================================================
// Стек модальных окон + promise-диалог подтверждения.
//
// Стек нужен, чтобы Escape и кнопки-крестики всегда закрывали
// ИМЕННО верхнее окно: подтверждение удаления может открыться
// поверх модалки задачи.
// ==========================================================

import { byId } from "./dom.js";
import { showToast } from "./toast.js";

const modalStack = [];
const onCloseCallbacks = new Map(); // overlay id -> callback
const beforeCloseCallbacks = new Map();
const pendingCloses = new WeakSet();
const focusReturnTargets = new WeakMap();

function focusableElements(ov) {
  return [...ov.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )].filter(element =>
    !element.closest("[hidden], [inert], [aria-hidden='true']")
    && element.getClientRects().length > 0
  );
}

export function openOverlay(id, onClose) {
  const ov = byId(id);
  if (!ov) return null;
  if (modalStack.includes(ov)) return ov;
  focusReturnTargets.set(ov, document.activeElement);
  ov.classList.remove("hidden");
  modalStack.push(ov);
  if (onClose) onCloseCallbacks.set(id, onClose);
  requestAnimationFrame(() => {
    if (modalStack[modalStack.length - 1] !== ov) return;
    const dialog = ov.querySelector('[role="dialog"], [role="alertdialog"]') || ov;
    const target = focusableElements(ov)[0] || dialog;
    if (target === dialog && !dialog.hasAttribute("tabindex")) dialog.tabIndex = -1;
    target.focus();
  });
  return ov;
}

export function setOverlayBeforeClose(id, callback) {
  if (callback) beforeCloseCallbacks.set(id, callback);
  else beforeCloseCallbacks.delete(id);
}

function finishClose(ov) {
  const idx = modalStack.lastIndexOf(ov);
  if (idx !== -1) modalStack.splice(idx, 1);
  ov.classList.add("hidden");
  beforeCloseCallbacks.delete(ov.id);
  const cb = onCloseCallbacks.get(ov.id);
  if (cb) {
    onCloseCallbacks.delete(ov.id);
    cb();
  }
  const returnTarget = focusReturnTargets.get(ov);
  focusReturnTargets.delete(ov);
  if (returnTarget && returnTarget.isConnected) returnTarget.focus();
}

export function closeOverlay(ov, { skipBeforeClose = false } = {}) {
  if (!ov) return;
  const beforeClose = beforeCloseCallbacks.get(ov.id);
  if (!skipBeforeClose && beforeClose) {
    if (pendingCloses.has(ov)) return;
    let result;
    try {
      result = beforeClose();
    } catch (error) {
      console.error(`[QuestLog] Не удалось проверить закрытие окна ${ov.id}:`, error);
      showToast("Не удалось проверить несохранённые изменения; окно оставлено открытым");
      return;
    }
    if (result && typeof result.then === "function") {
      pendingCloses.add(ov);
      result.then(allowed => {
        pendingCloses.delete(ov);
        if (allowed) closeOverlay(ov, { skipBeforeClose: true });
      }).catch(error => {
        pendingCloses.delete(ov);
        console.error(`[QuestLog] Не удалось проверить закрытие окна ${ov.id}:`, error);
        showToast("Не удалось проверить несохранённые изменения; окно оставлено открытым");
      });
      return;
    }
    if (result === false) return;
  }
  finishClose(ov);
}

export function closeTopModal() {
  closeOverlay(modalStack[modalStack.length - 1]);
}

export function isModalOpen() {
  return modalStack.length > 0;
}

export function showModal(id, onClose) {
  openOverlay(id, onClose);
}
export function hideModal(id) {
  closeOverlay(byId(id));
}

// Promise-based confirm dialog (no native window.confirm)
export function confirmDialog(
  message,
  {
    title = "Подтверждение",
    okLabel = "Удалить",
    danger = true,
    deleteAction = true,
    emphasize = "",
  } = {},
) {
  return new Promise((resolve) => {
    byId("confirm-title").textContent = title;
    const messageElement = byId("confirm-text");
    const emphasisStart = emphasize ? message.indexOf(emphasize) : -1;
    if (emphasisStart === -1) {
      messageElement.textContent = message;
    } else {
      const emphasisEnd = emphasisStart + emphasize.length;
      const strong = document.createElement("strong");
      strong.textContent = emphasize;
      messageElement.textContent = "";
      messageElement.append(
        document.createTextNode(message.slice(0, emphasisStart)),
        strong,
        document.createTextNode(message.slice(emphasisEnd)),
      );
    }
    const ok = byId("confirm-ok");
    ok.textContent = okLabel;
    // Корзина уместна только у удаления; «Восстановить» и «Отменить
    // изменения» остаются красными, но без иконки.
    ok.className = danger
      ? `btn-delete${deleteAction ? "" : " no-icon"}`
      : "btn-primary";

    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      ok.onclick = null;
      byId("confirm-cancel").onclick = null;
      closeOverlay(byId("confirm-modal"));
      resolve(value);
    };
    ok.onclick = () => finish(true);
    byId("confirm-cancel").className = "btn-secondary";
    byId("confirm-cancel").onclick = () => finish(false);

    openOverlay("confirm-modal", () => finish(false));
    setTimeout(() => ok.focus(), 30);
  });
}

// Escape закрывает верхнюю модалку. Один слушатель на всё приложение.
export function bindModalEscape() {
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modalStack.length) closeTopModal();
    if (e.key !== "Tab" || !modalStack.length) return;
    const top = modalStack[modalStack.length - 1];
    // Открытое меню select-picker поверх модалки: Tab закрывает меню
    // самим picker'ом, а не возвращается к трапу модалки (popup в <body>,
    // поэтому фокус внутри него не «внутри» модалки по containment).
    if (e.target instanceof Element && e.target.closest(".select-picker-popup")) return;
    const focusable = focusableElements(top);
    if (!focusable.length) {
      e.preventDefault();
      const dialog = top.querySelector('[role="dialog"], [role="alertdialog"]') || top;
      if (!dialog.hasAttribute("tabindex")) dialog.tabIndex = -1;
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && (document.activeElement === first || !top.contains(document.activeElement))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !top.contains(document.activeElement))) {
      e.preventDefault();
      first.focus();
    }
  });

  // Модалки закрываются ТОЛЬКО явными кнопками (крестик / «Отмена» / «Закрыть»)
  // или Escape: случайный клик по фону больше не закрывает окно и не теряет данные.
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () =>
      closeOverlay(btn.closest(".modal-overlay")),
    );
  });
}
