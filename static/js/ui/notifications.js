// ==========================================================
// Встроенная панель напоминаний.
//
// Напоминания о сроках и давно не менявшихся задачах приходят
// из desktop.py через /api/reminders и показываются внутри окна
// QuestLog: кнопка-колокольчик со счётчиком открывает список.
// В веб-версии маршрута нет, поэтому кнопка остаётся скрытой.
// ==========================================================

import { byId } from "../core/dom.js";
import { API } from "../core/api.js";

const POLL_MS = 60000;

function remindersWord(count) {
  const tail = count % 10;
  const tail100 = count % 100;
  if (tail === 1 && tail100 !== 11) return "напоминание";
  if (tail >= 2 && tail <= 4 && !(tail100 >= 12 && tail100 <= 14)) {
    return "напоминания";
  }
  return "напоминаний";
}

export function bindNotifications({ autoPoll = true } = {}) {
  const button = byId("notifications-btn");
  const panel = byId("notifications-panel");
  const list = byId("notifications-list");
  const empty = byId("notifications-empty");
  const subtitle = byId("notifications-subtitle");
  const badge = byId("notifications-badge");
  const closeButton = byId("notifications-close");
  const card = panel ? panel.querySelector(".notifications-card") : null;
  if (!button || !panel || !list || !card) return null;

  let reminders = [];
  let loaded = false;

  function positionPanel() {
    const narrow = window.matchMedia && window.matchMedia("(max-width: 720px)").matches;
    if (narrow) {
      card.style.left = "";
      card.style.top = "";
      return;
    }
    const rect = button.getBoundingClientRect();
    const viewport = document.documentElement.clientWidth || window.innerWidth || 1024;
    const width = Math.min(360, viewport - 24);
    let left = rect.right - width;
    left = Math.max(12, Math.min(left, viewport - width - 12));
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(rect.bottom + 8)}px`;
  }

  function render() {
    const count = reminders.length;
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.hidden = count === 0;
    const label = count ? `Напоминания: ${count}` : "Напоминания";
    button.title = label;
    button.setAttribute("aria-label", label);
    subtitle.textContent = count ? `${count} ${remindersWord(count)}` : "";

    list.textContent = "";
    reminders.forEach((item) => {
      const row = document.createElement("button");
      row.type = "button";
      const kind = item.kind === "due" ? "due" : "stale";
      row.className = `notification-item notification-${kind}`;
      row.dataset.taskId = String(item.task_id);
      row.dataset.boardId = String(item.board_id);

      const stamp = document.createElement("span");
      stamp.className = "notification-kind";
      stamp.textContent = kind === "due" ? "Срок" : "Без движения";

      const body = document.createElement("span");
      body.className = "notification-body";
      const title = document.createElement("span");
      title.className = "notification-title";
      title.textContent = item.title || "";
      const meta = document.createElement("span");
      meta.className = "notification-meta";
      const board = item.board_name ? `Доска «${item.board_name}» · ` : "";
      meta.textContent = board + (item.detail || "");
      body.append(title, meta);
      row.append(stamp, body);

      row.addEventListener("click", () => {
        closePanel();
        if (window.TaskBoard && typeof window.TaskBoard.openTask === "function") {
          Promise.resolve(
            window.TaskBoard.openTask(Number(item.task_id), Number(item.board_id)),
          ).catch((error) => {
            console.error("[QuestLog] Не удалось открыть задачу из напоминания:", error);
          });
        }
      });
      list.appendChild(row);
    });

    list.hidden = count === 0;
    empty.hidden = count > 0;
  }

  function openPanel() {
    panel.classList.remove("hidden");
    button.setAttribute("aria-expanded", "true");
    positionPanel();
    load();
    const first = list.querySelector(".notification-item") || closeButton || card;
    if (first && typeof first.focus === "function") first.focus();
  }

  function closePanel({ restoreFocus = false } = {}) {
    if (panel.classList.contains("hidden")) return;
    panel.classList.add("hidden");
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus) button.focus();
  }

  function togglePanel() {
    if (panel.classList.contains("hidden")) openPanel();
    else closePanel({ restoreFocus: true });
  }

  async function load() {
    try {
      const payload = await API.get("/api/reminders");
      reminders = Array.isArray(payload && payload.reminders) ? payload.reminders : [];
      loaded = true;
      button.hidden = false;
      render();
    } catch (error) {
      // В веб-версии маршрута нет — не показываем колокольчик и не шумим.
      if (loaded) {
        console.error("[QuestLog] Не удалось обновить напоминания:", error);
      }
    }
  }

  button.addEventListener("click", togglePanel);
  closeButton?.addEventListener("click", () => closePanel({ restoreFocus: true }));
  panel.addEventListener("click", (event) => {
    if (event.target === panel) closePanel({ restoreFocus: true });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.classList.contains("hidden")) {
      event.preventDefault();
      closePanel({ restoreFocus: true });
    }
  });
  window.addEventListener("resize", () => {
    if (!panel.classList.contains("hidden")) positionPanel();
  });

  load();
  if (autoPoll) window.setInterval(load, POLL_MS);
  return { refresh: load, close: closePanel };
}
