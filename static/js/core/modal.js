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

export function openOverlay(id, onClose) {
  const ov = byId(id);
  if (!ov) return null;
  if (modalStack.includes(ov)) return ov;
  ov.classList.remove("hidden");
  modalStack.push(ov);
  if (onClose) onCloseCallbacks.set(id, onClose);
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
  { title = "Подтверждение", okLabel = "Удалить", danger = true } = {},
) {
  return new Promise((resolve) => {
    byId("confirm-title").textContent = title;
    byId("confirm-text").textContent = message;
    const ok = byId("confirm-ok");
    ok.textContent = okLabel;
    ok.className = danger ? "btn-danger" : "btn-primary";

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
  });

  // Модалки закрываются ТОЛЬКО явными кнопками (крестик / «Отмена» / «Закрыть»)
  // или Escape: случайный клик по фону больше не закрывает окно и не теряет данные.
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () =>
      closeOverlay(btn.closest(".modal-overlay")),
    );
  });
}
