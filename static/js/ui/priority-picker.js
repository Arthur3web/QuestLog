// ==========================================================
// Приоритет — общий select-picker с цветным штампом.
//
// Родной <select> по-прежнему хранит значение для task-modal,
// filters и task-card. Вид и поведение меню задаёт единый компонент,
// поэтому во всех местах одинаковые значок, отступы и клавиатура.
// ==========================================================

import { byId, escapeHtml } from "../core/dom.js";
import { PRIORITY_LABEL } from "../core/config.js";
import { enhanceSelect } from "./select-picker.js";

const PRIORITY_SELECT_IDS = ["tm-priority", "task-filter-priority", "cm-priority"];

function stampHtml(priority) {
  if (!PRIORITY_LABEL[priority]) return "";
  return `<span class="card-stamp card-stamp--static card-stamp--${priority}" aria-hidden="true">${escapeHtml(PRIORITY_LABEL[priority])}</span>`;
}

export function initPriorityPickers() {
  PRIORITY_SELECT_IDS.forEach(id => {
    const select = byId(id);
    if (!select) return;
    enhanceSelect(select, {
      renderValue: option => stampHtml(option?.value),
      renderOption: option => stampHtml(option.value),
      // Штамп уже показывает выбранный вариант, поэтому галочка не нужна.
      showCheck: false,
    });
  });
}
