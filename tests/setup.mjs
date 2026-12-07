// Общая настройка jsdom-окружения для юнит-тестов фронтенда.
// Подключается через --import в npm test до загрузки тестируемых модулей.
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", { url: "http://localhost" });

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.MutationObserver = dom.window.MutationObserver;
// В jsdom конструктор Event живёт на window; глобальный Event должен
// совпадать с ним, иначе dispatchEvent отвергает созданные события.
globalThis.Event = dom.window.Event;
globalThis.Option = dom.window.Option;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
globalThis.KeyboardEvent = dom.window.KeyboardEvent;
globalThis.requestAnimationFrame = callback => setTimeout(callback, 0);

// jsdom не делает раскладку: offsetHeight/getBoundingClientRect возвращают 0.
// Задаём правдоподобные значения, чтобы position() и логика maxHeight
// limitToInitialOptions могли отрабатывать в тестах.
Object.defineProperty(dom.window.Element.prototype, "getBoundingClientRect", {
  value() {
    return { top: 100, bottom: 132, left: 50, right: 230, width: 180, height: 32, x: 50, y: 100 };
  },
  writable: true,
  configurable: true,
});
Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", {
  get() {
    if (this.classList && this.classList.contains("select-picker-option")) return 28;
    if (this.classList && this.classList.contains("select-picker-popup")) {
      const items = this.querySelectorAll ? this.querySelectorAll(".select-picker-option") : [];
      return 40 + 28 * items.length;
    }
    if (this.classList && this.classList.contains("select-picker-trigger")) return 32;
    return 32;
  },
  configurable: true,
});
dom.window.innerWidth = 1024;
dom.window.innerHeight = 768;
