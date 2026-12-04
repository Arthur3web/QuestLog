// ==========================================================
// Select picker — единый выпадающий список приложения.
//
// Родной <select> остаётся источником значения: его читают и меняют
// task-modal, filters и task-card. Поверх него рисуется кнопка и меню,
// поэтому остальная логика продолжает работать с select.value и change.
// ==========================================================

import { byId, escapeHtml } from "../core/dom.js";
import { renderIcons } from "../core/icons.js";

const MENU_MARGIN = 8;
const MENU_GAP = 4;
// Запас высоты: пять текущих колонок помещаются целиком; новые
// колонки добавляют пункты, и тогда меню начинает прокручиваться.
const MENU_MAX_HEIGHT = 420;
// Если внизу меньше этого места, меню раскрывается вверх, когда сверху просторнее.
const MENU_FLIP_THRESHOLD = 220;

export function computePickerPosition({
  rectLeft, rectTop, rectBottom, rectWidth,
  viewportWidth, viewportHeight,
  itemHeights = [], chromeHeight = 0,
  visibleOptionLimit = 0,
  minWidth = 180,
  menuMargin = MENU_MARGIN, menuGap = MENU_GAP,
  menuMaxHeight = MENU_MAX_HEIGHT, menuFlipThreshold = MENU_FLIP_THRESHOLD,
}) {
  const width = Math.min(Math.max(rectWidth, minWidth), viewportWidth - menuMargin * 2);
  const totalItemHeight = itemHeights.reduce((sum, h) => sum + h, 0);
  const naturalHeight = chromeHeight + totalItemHeight;
  const firstItemHeight = itemHeights.length ? itemHeights[0] : 0;
  const limitedHeight = visibleOptionLimit && itemHeights.length > visibleOptionLimit
    ? chromeHeight + firstItemHeight * visibleOptionLimit
    : naturalHeight;
  const spaceBelow = viewportHeight - rectBottom - menuMargin - menuGap;
  const spaceAbove = rectTop - menuMargin - menuGap;
  const openAbove = spaceBelow < Math.min(limitedHeight, menuFlipThreshold) && spaceAbove > spaceBelow;
  const available = Math.max(96, openAbove ? spaceAbove : spaceBelow);
  const maxHeight = Math.min(limitedHeight, available, menuMaxHeight);
  const left = Math.max(menuMargin, Math.min(rectLeft, viewportWidth - width - menuMargin));
  return { width, maxHeight, left, openAbove };
}

function fieldLabel(select) {
  const field = select.closest(".tm-field, .task-filter-field, .context-menu-field, .mobile-setting-field, label");
  const label = field?.querySelector(":scope > .tm-field-label, :scope > span, :scope > .cm-label");
  return (label?.textContent || select.getAttribute("aria-label") || "Выбор").trim();
}

function selectedOption(select) {
  return select.selectedIndex >= 0 ? select.options[select.selectedIndex] : null;
}

function optionLabel(option) {
  return option ? option.textContent.trim() : "";
}

function enabledOptions(menu) {
  return [...menu.querySelectorAll(".select-picker-option:not([disabled])")];
}

function preferredOption(menu) {
  const options = enabledOptions(menu);
  return options.find(item => item.getAttribute("aria-selected") === "true") || options[0] || null;
}

const pickerControllers = new WeakMap();
const pickers = new Set();
let pickerGlobalEventsBound = false;

// Один набор слушателей на весь модуль. Каждый picker только сообщает,
// открыт ли он и содержит ли событие, — без собственных document/window
// обработчиков.
function bindPickerGlobalEvents() {
  if (pickerGlobalEventsBound) return;
  pickerGlobalEventsBound = true;

  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    for (const picker of pickers) {
      if (!picker.isOpen()) continue;
      event.preventDefault();
      event.stopImmediatePropagation();
      picker.close();
      return;
    }
  }, true);

  document.addEventListener("pointerdown", event => {
    for (const picker of pickers) {
      if (!picker.isOpen() || picker.contains(event.target)) continue;
      picker.close({ restoreFocus: false });
    }
  });

  window.addEventListener("resize", () => {
    for (const picker of pickers) {
      if (picker.isOpen()) picker.position();
    }
  });
  window.addEventListener("scroll", event => {
    for (const picker of pickers) {
      if (!picker.isOpen() || picker.containsPopup(event.target)) continue;
      picker.repositionOrClose();
    }
  }, true);

  // Один делегированный слушатель на весь документ: любое изменение
  // родного <select>, у которого есть контроллер пикера, синхронизирует
  // его кнопку. Ручные вызовы syncSelect после этого не нужны.
  document.addEventListener("change", event => {
    const select = event.target;
    if (!(select instanceof HTMLSelectElement)) return;
    const controller = pickerControllers.get(select);
    if (!controller) return;
    controller.sync();
  });
}

// Ручная синхронизация: после записи value обычно не нужна (сеттер
// перехвачен), но нужна после пересборки options через innerHTML и если
// override не сработал.
export function syncSelect(select) {
  pickerControllers.get(select)?.sync();
}

// Убираем picker вместе с его меню в <body> (динамические списки ролей).
export function destroySelect(select) {
  pickerControllers.get(select)?.destroy();
}

// Фокус на скрытый select бесполезен: переводим его на видимую кнопку.
export function focusSelect(select) {
  pickerControllers.get(select)?.trigger.focus();
}

// options — массив id или объектов { id, renderValue, renderOption, searchable, showCheck }.
export function initSelectPickers(options) {
  options.forEach(config => {
    const select = typeof config === "string" ? byId(config) : byId(config.id);
    if (!select) return;
    enhanceSelect(select, typeof config === "string" ? {} : config);
  });
}

export function enhanceSelect(select, config = {}) {
  if (!select || select.dataset.selectPickerReady) return null;
  select.dataset.selectPickerReady = "1";

  const label = fieldLabel(select);
  const searchable = Boolean(config.searchable);
  const wrap = document.createElement("div");
  wrap.className = "select-picker";
  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);
  // Родной список скрыт: открывать его пользователю больше не нужно.
  select.classList.add("select-picker-native");
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "select-picker-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  // Стабильные хуки для браузерных тестов: не зависят от текста и разметки.
  trigger.dataset.testid = "select-picker-trigger";
  trigger.dataset.selectId = select.id || "";

  const valueEl = document.createElement("span");
  valueEl.className = "select-picker-value";
  const chevron = document.createElement("span");
  chevron.className = "select-picker-chevron";
  chevron.dataset.icon = "chevronDown";
  chevron.setAttribute("aria-hidden", "true");
  trigger.append(valueEl, chevron);

  // Для статусов запоминаем число колонок при первом заполнении.
  // Пока список не вырос, он виден целиком; новые колонки прокручиваются.
  let visibleOptionLimit = config.maxVisibleOptions || null;

  const menu = document.createElement("div");
  menu.className = "select-picker-menu";
  menu.id = `select-picker-menu-${select.id || "select"}`;
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", label);
  trigger.setAttribute("aria-controls", menu.id);

  const popup = document.createElement("div");
  popup.className = "select-picker-popup";
  popup.hidden = true;
  popup.dataset.testid = "select-picker-popup";
  popup.dataset.selectId = select.id || "";
  const search = searchable ? document.createElement("input") : null;
  if (search) {
    search.type = "search";
    search.className = "select-picker-search";
    search.placeholder = "Поиск…";
    search.autocomplete = "off";
    search.id = `${menu.id}-search`;
    search.setAttribute("role", "combobox");
    search.setAttribute("aria-autocomplete", "list");
    search.setAttribute("aria-label", `Поиск: ${label}`);
    search.setAttribute("aria-controls", menu.id);
    search.setAttribute("aria-expanded", "false");
    popup.append(search);
  }
  popup.append(menu);

  wrap.append(trigger);
  // Меню живёт прямо в <body>: так его не обрезает ни прокрутка модалки,
  // ни сдвинутая панель фильтров на мобильном.
  document.body.appendChild(popup);
  renderIcons(trigger);
  let activeSearchOption = null;
  let typeAheadBuffer = "";
  let typeAheadTimer = null;
  function resetTypeAhead() {
    typeAheadBuffer = "";
    if (typeAheadTimer) { clearTimeout(typeAheadTimer); typeAheadTimer = null; }
  }

  function sync() {
    const option = selectedOption(select);
    const current = optionLabel(option);
    const custom = config.renderValue?.(option, select);
    valueEl.innerHTML = custom
      || `<span class="select-picker-value-label">${escapeHtml(current || "Не выбрано")}</span>`;
    trigger.setAttribute("aria-label", `${label}: ${current || "не выбрано"}`);
    if (config.limitToInitialOptions && !visibleOptionLimit && select.options.length) {
      visibleOptionLimit = select.options.length;
    }
    const disabled = select.disabled || select.options.length === 0;
    trigger.disabled = disabled;
    wrap.classList.toggle("is-disabled", disabled);
  }

  function renderMenu() {
    menu.replaceChildren();
    activeSearchOption = null;
    resetTypeAhead();
    const query = search ? search.value.trim().toLocaleLowerCase("ru") : "";
    const visible = Array.from(select.options).filter(option =>
      !query || optionLabel(option).toLocaleLowerCase("ru").includes(query)
    );
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "select-picker-empty";
      empty.setAttribute("role", "status");
      empty.setAttribute("aria-live", "polite");
      empty.textContent = select.options.length ? "Ничего не найдено" : "Нет вариантов";
      menu.appendChild(empty);
      return;
    }
    visible.forEach((option, index) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "select-picker-option";
      item.dataset.value = option.value;
      item.dataset.testid = "select-picker-option";
      if (search) {
        item.id = `${menu.id}-option-${index}`;
        item.tabIndex = -1;
      }
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(option.selected));
      item.disabled = option.disabled;
      const custom = config.renderOption?.(option, select);
      if (custom) {
        item.innerHTML = custom;
      } else {
        const text = document.createElement("span");
        text.className = "select-picker-option-label";
        text.textContent = optionLabel(option);
        item.appendChild(text);
      }
      if (option.selected && config.showCheck !== false) {
        const check = document.createElement("span");
        check.className = "select-picker-check";
        check.dataset.icon = "check";
        check.setAttribute("aria-hidden", "true");
        item.appendChild(check);
      }
      menu.appendChild(item);
    });
    renderIcons(menu);
  }

  function position() {
    const rect = trigger.getBoundingClientRect();
    popup.style.maxHeight = "none";
    const items = [...menu.querySelectorAll(".select-picker-option")];
    const itemHeights = items.map(item => item.offsetHeight);
    const totalItemHeight = itemHeights.reduce((sum, h) => sum + h, 0);
    const chromeHeight = popup.offsetHeight - totalItemHeight;
    const result = computePickerPosition({
      rectLeft: rect.left,
      rectTop: rect.top,
      rectBottom: rect.bottom,
      rectWidth: rect.width,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      itemHeights,
      chromeHeight,
      visibleOptionLimit,
      minWidth: typeof config.minWidth === "number" ? config.minWidth : 180,
    });
    popup.style.width = `${result.width}px`;
    popup.style.maxHeight = `${result.maxHeight}px`;
    popup.style.left = `${result.left}px`;
    popup.style.top = result.openAbove ? "auto" : `${rect.bottom + MENU_GAP}px`;
    popup.style.bottom = result.openAbove ? `${window.innerHeight - rect.top + MENU_GAP}px` : "auto";
  }

  function repositionOrClose() {
    const rect = trigger.getBoundingClientRect();
    if (!trigger.isConnected || rect.bottom < 0 || rect.top > window.innerHeight) {
      close({ restoreFocus: false });
      return;
    }
    position();
  }

  function focusSelected() {
    preferredOption(menu)?.focus();
  }

  function setSearchActive(option) {
    menu.querySelectorAll(".select-picker-option").forEach(item => {
      item.classList.toggle("is-active", item === option);
    });
    activeSearchOption = option;
    if (!search) return;
    if (option) search.setAttribute("aria-activedescendant", option.id);
    else search.removeAttribute("aria-activedescendant");
    option?.scrollIntoView?.({ block: "nearest" });
  }

  function resetSearchActive() {
    setSearchActive(preferredOption(menu));
  }

  function moveSearchActive(delta) {
    const options = enabledOptions(menu);
    if (!options.length) return;
    const index = options.indexOf(activeSearchOption);
    setSearchActive(index < 0
      ? options[delta > 0 ? 0 : options.length - 1]
      : options[(index + delta + options.length) % options.length]
    );
  }

  function open() {
    if (!popup.hidden) return;
    resetTypeAhead();
    // Страховка: подтягиваем подпись кнопки на случай, если сеттер
    // value не был перехвачен или значение менялось без события change.
    sync();
    if (trigger.disabled) return;
    if (search) search.value = "";
    renderMenu();
    popup.hidden = false;
    wrap.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    if (search) {
      search.setAttribute("aria-expanded", "true");
      search.focus({ preventScroll: true });
    }
    position();
    if (search) resetSearchActive();
    else focusSelected();
  }

  function close({ restoreFocus = true } = {}) {
    if (popup.hidden) return;
    popup.hidden = true;
    wrap.classList.remove("is-open");
    trigger.setAttribute("aria-expanded", "false");
    if (search) {
      search.setAttribute("aria-expanded", "false");
      search.removeAttribute("aria-activedescendant");
    }
    activeSearchOption = null;
    resetTypeAhead();
    if (restoreFocus && trigger.isConnected) trigger.focus();
  }

  function choose(value) {
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    }
    close();
  }

  trigger.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (popup.hidden) open();
    else close();
  });
  trigger.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      open();
    }
  });
  // Tab закрывает меню и возвращает фокус на кнопку. Дальше браузер
  // обрабатывает Tab штатно — уже от кнопки внутри модалки.
  popup.addEventListener("keydown", event => {
    if (event.key === "Tab") close();
  });

  if (search) {
    search.addEventListener("input", () => {
      renderMenu();
      position();
      resetSearchActive();
    });
    search.addEventListener("keydown", event => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        moveSearchActive(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const options = enabledOptions(menu);
        setSearchActive(options[event.key === "Home" ? 0 : options.length - 1] || null);
        return;
      }
      if (event.key === "Enter") {
        const active = activeSearchOption || enabledOptions(menu)[0];
        if (!active) return;
        event.preventDefault();
        choose(active.dataset.value);
      }
    });
  }

  menu.addEventListener("click", event => {
    const option = event.target.closest(".select-picker-option");
    if (!option) return;
    event.stopPropagation();
    choose(option.dataset.value);
  });
  menu.addEventListener("keydown", event => {
    // В режиме поиска ввод идёт в поле поиска — type-ahead не перехватываем.
    if (search && event.target === search) return;
    // Type-ahead: печать символа переносит фокус на первый пункт,
    // чья подпись начинается с набранных символов (с накоплением).
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== " ") {
      event.preventDefault();
      const ch = event.key.toLocaleLowerCase("ru");
      if (typeAheadTimer) clearTimeout(typeAheadTimer);
      typeAheadBuffer += ch;
      typeAheadTimer = setTimeout(resetTypeAhead, 500);
      const list = enabledOptions(menu);
      const match = list.find(item => item.textContent.trim().toLocaleLowerCase("ru").startsWith(typeAheadBuffer));
      if (match) match.focus();
      return;
    }
    // Пробел не перехватываем: он должен нажать кнопку пункта штатно,
    // а не перевести фокус на следующий, как стрелки.
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" &&
        event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const list = enabledOptions(menu);
    if (!list.length) return;
    if (event.key === "Home" || event.key === "End") {
      list[event.key === "Home" ? 0 : list.length - 1].focus();
      return;
    }
    const index = list.indexOf(document.activeElement);
    const next = event.key === "ArrowDown"
      ? (index + 1) % list.length
      : (index - 1 + list.length) % list.length;
    list[next].focus();
  });

  // Варианты статуса и исполнителя обновляются динамически.
  const observer = new MutationObserver(() => {
    sync();
    if (!popup.hidden) {
      renderMenu();
      position();
      if (search) resetSearchActive();
      else focusSelected();
    }
  });
  observer.observe(select, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });

  function destroy() {
    resetTypeAhead();
    observer.disconnect();
    popup.remove();
    pickers.delete(controller);
    pickerControllers.delete(select);
    try { delete select.value; } catch (e) {}
    delete select.dataset.selectPickerReady;
  }

  // Автосинхронизация: перехватываем сеттер select.value, чтобы запись
  // programmatic обновляла кнопку без ручных syncSelect. Если переопределить
  // не удалось (нестандартная среда), остаётся sync() при open() и ручной
  // syncSelect/select.value + dispatchEvent("change") (глобальный слушатель).
  try {
    const proto = Object.getPrototypeOf(select);
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && typeof desc.get === "function" && typeof desc.set === "function") {
      Object.defineProperty(select, "value", {
        get() { return desc.get.call(this); },
        set(v) { desc.set.call(this, v); sync(); },
        configurable: true,
      });
    }
  } catch (e) {
    // переопределение не удалось — см. комментарий выше
  }
  sync();
  const controller = {
    close, open, select, sync, trigger, destroy,
    isOpen: () => !popup.hidden,
    contains: target => popup.contains(target) || trigger.contains(target),
    containsPopup: target => popup.contains(target),
    position,
    repositionOrClose,
  };
  pickerControllers.set(select, controller);
  pickers.add(controller);
  bindPickerGlobalEvents();
  return controller;
}
