import assert from "node:assert/strict";
import { test } from "node:test";

globalThis.localStorage = window.localStorage;
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
});

function setupDom() {
  document.body.innerHTML = `
    <div id="task-modal" class="modal-overlay hidden" role="dialog" aria-modal="true">
      <button id="tm-close">Закрыть</button>
    </div>
  `;
}

function tick(times = 5) {
  return (async () => {
    for (let i = 0; i < times; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  })();
}

test("modal closes on Escape when clean", async () => {
  setupDom();
  const { openOverlay, bindModalEscape, isModalOpen } = await import(
    "../../static/js/core/modal.js"
  );
  bindModalEscape();
  openOverlay("task-modal", () => {});
  assert.equal(isModalOpen(), true);
  assert.equal(document.getElementById("task-modal").classList.contains("hidden"), false);

  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.equal(isModalOpen(), false);
  assert.equal(document.getElementById("task-modal").classList.contains("hidden"), true);
});
