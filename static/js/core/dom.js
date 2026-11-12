// ==========================================================
// Мелкие DOM-помощники, используемые всеми view-модулями.
// ==========================================================

// Короткий доступ к document.getElementById
export function byId(id) {
  return document.getElementById(id);
}

// Безопасная вставка текста в HTML-шаблоны.
// Кавычки экранируются тоже: этим же значением заполняются атрибуты
// (title, aria-label), а без них кавычка в названии задачи закрыла бы
// атрибут и позволила бы дописать в тег свой обработчик.
const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(str) {
  return String(str == null ? "" : str).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

// Первые две буквы имени — для аватара
export function initials(name) {
  return name.trim().slice(0, 2).toUpperCase();
}

// Делегирование: один обработчик на контейнер вместо N на строки.
// Дочерний элемент ищется по селектору вверх от e.target.
export function delegate(container, selector, eventName, handler) {
  container.addEventListener(eventName, (e) => {
    const target = e.target.closest(selector);
    if (target && container.contains(target)) handler(e, target);
  });
}
