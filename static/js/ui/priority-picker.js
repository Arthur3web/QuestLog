// ==========================================================
// Выбор приоритета — тем же штампом, что на карточках доски.
//
// Родной <select> остаётся источником значения: его читают и меняют
// task-modal, filters и task-card. Поверх него рисуется кнопка с меню,
// поэтому логика остальных модулей не меняется — достаточно, чтобы они
// по-прежнему работали с select.value и событием change.
// ==========================================================

import { byId, escapeHtml } from "../core/dom.js";
import { PRIORITY_LABEL } from "../core/config.js";

// Штамп сам содержит название уровня, поэтому отдельная подпись рядом
// не нужна: цвет и текст — ровно как на карточке.
function stampHtml(priority) {
  if (!PRIORITY_LABEL[priority]) return "";
  return `<span class="card-stamp card-stamp--static card-stamp--${priority}" aria-hidden="true">${escapeHtml(PRIORITY_LABEL[priority])}</span>`;
}

function currentLabel(select) {
  const option = select.options[select.selectedIndex] || select.options[0];
  return option ? option.textContent.trim() : "";
}

function createPicker(select) {
  const wrap = document.createElement("div");
  wrap.className = "priority-picker";
  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);
  // Родной список скрыт: открывать его пользователю больше не нужно.
  select.classList.add("priority-picker-native");
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");

  const button = document.createElement("button");
  button.type = "button";
  button.className = "priority-picker-button";
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");

  const valueEl = document.createElement("span");
  valueEl.className = "priority-picker-value";
  const caret = document.createElement("span");
  caret.className = "priority-picker-caret";
  caret.setAttribute("aria-hidden", "true");
  caret.textContent = "▾";
  button.append(valueEl, caret);

  const menu = document.createElement("div");
  menu.className = "priority-picker-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;

  wrap.append(button);
  // Меню живёт прямо в <body>: так его не обрезает ни прокрутка модалки,
  // ни сдвинутая панель фильтров на мобильном (у неё свой transform).
  document.body.appendChild(menu);

  let activeIndex = -1;

  function options() {
    return Array.from(menu.querySelectorAll(".priority-picker-option"));
  }

  // Штамп на кнопке всегда отражает выбранное значение; текст остаётся
  // только у пункта без приоритета («Все» в фильтрах).
  function sync() {
    const label = currentLabel(select);
    valueEl.innerHTML = stampHtml(select.value)
      || `<span class="priority-picker-value-label">${escapeHtml(label)}</span>`;
    button.setAttribute("aria-label", `Приоритет: ${label}`);
    options().forEach(el => el.setAttribute("aria-selected", String(el.dataset.value === select.value)));
  }

  function renderMenu() {
    menu.textContent = "";
    Array.from(select.options).forEach(option => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "priority-picker-option";
      item.setAttribute("role", "option");
      item.dataset.value = option.value;
      item.setAttribute("aria-selected", String(option.value === select.value));
      const stamp = stampHtml(option.value);
      if (stamp) {
        item.innerHTML = stamp;
      } else {
        const label = document.createElement("span");
        label.className = "priority-picker-option-label";
        label.textContent = option.textContent.trim();
        item.appendChild(label);
      }
      menu.appendChild(item);
    });
  }

  function setActive(index) {
    const list = options();
    if (!list.length) return;
    activeIndex = (index + list.length) % list.length;
    list.forEach((el, i) => el.classList.toggle("is-active", i === activeIndex));
    list[activeIndex].scrollIntoView({ block: "nearest" });
  }

  // Ставим меню под кнопкой, а если снизу мало места (мобильный экран,
  // поле у нижней кромки) — над ней, и всегда держим внутри экрана.
  function position() {
    const margin = 8;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const rect = button.getBoundingClientRect();
    menu.style.minWidth = `${Math.min(rect.width, viewportWidth - margin * 2)}px`;
    menu.style.maxHeight = `${Math.min(260, viewportHeight - margin * 2)}px`;
    const spaceBelow = viewportHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    let below = spaceBelow >= menu.offsetHeight || spaceBelow >= spaceAbove;
    // Если выбранная сторона тесная (маленький экран, клавиатура),
    // меню ужимается по высоте и прокручивается внутри, но не вылезает.
    const available = (below ? spaceBelow : spaceAbove) - 4;
    if (menu.offsetHeight > available) {
      menu.style.maxHeight = `${Math.max(96, available)}px`;
      below = spaceBelow >= menu.offsetHeight || spaceBelow >= spaceAbove;
    }
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;
    const top = below ? rect.bottom + 4 : rect.top - menuHeight - 4;
    menu.style.left = `${Math.max(margin, Math.min(rect.left, viewportWidth - menuWidth - margin))}px`;
    menu.style.top = `${Math.max(margin, Math.min(top, viewportHeight - menuHeight - margin))}px`;
  }

  function open() {
    if (!menu.hidden) return;
    renderMenu();
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    position();
    const selected = options().findIndex(el => el.dataset.value === select.value);
    setActive(selected < 0 ? 0 : selected);
    options()[activeIndex]?.focus();
  }

  function close() {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }

  function choose(next) {
    if (select.value !== next) {
      select.value = next;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    close();
    button.focus();
  }

  // Программная запись select.value (открытие задачи, сброс фильтров)
  // должна обновлять кнопку, поэтому перехватываем сеттер.
  const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  Object.defineProperty(select, "value", {
    configurable: true,
    get() {
      return valueDescriptor.get.call(this);
    },
    set(next) {
      valueDescriptor.set.call(this, next);
      sync();
    },
  });

  button.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (menu.hidden) open();
    else close();
  });

  button.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      open();
    }
    if (event.key === "Escape") close();
  });

  menu.addEventListener("click", event => {
    const option = event.target.closest(".priority-picker-option");
    if (!option) return;
    event.stopPropagation();
    choose(option.dataset.value);
  });

  menu.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      button.focus();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive(activeIndex + (event.key === "ArrowDown" ? 1 : -1));
      options()[activeIndex]?.focus();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const active = options()[activeIndex];
      if (active) choose(active.dataset.value);
      return;
    }
    if (event.key === "Tab") close();
  });

  // Меню закрывается кликом мимо и при прокрутке окна, как обычный список.
  // Меню лежит в <body>, поэтому проверяем его отдельно от обёртки.
  document.addEventListener("click", event => {
    if (!wrap.contains(event.target) && !menu.contains(event.target)) close();
  });
  window.addEventListener("resize", close);
  // Прокрутка меню — это не повод его закрывать (её же вызывает
  // прокрутка к активному пункту при открытии). Прокрутка страницы
  // или панели сдвигает кнопку — меню переезжает за ней.
  window.addEventListener("scroll", event => {
    if (menu.contains(event.target) || menu.hidden) return;
    const rect = button.getBoundingClientRect();
    if (!button.isConnected || rect.bottom < 0 || rect.top > window.innerHeight) close();
    else position();
  }, true);

  sync();
}

// Приоритет выбирают в трёх местах: модалка задачи, фильтры доски
// и контекстное меню карточки. Везде — один и тот же вид.
const PRIORITY_SELECT_IDS = ["tm-priority", "task-filter-priority", "cm-priority"];

export function initPriorityPickers() {
  PRIORITY_SELECT_IDS.forEach(id => {
    const select = byId(id);
    if (!select || select.dataset.priorityPickerReady) return;
    select.dataset.priorityPickerReady = "1";
    createPicker(select);
  });
}
