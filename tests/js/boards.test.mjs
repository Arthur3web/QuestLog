import assert from "node:assert/strict";
import { test } from "node:test";

if (!globalThis.localStorage) globalThis.localStorage = window.localStorage;
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
});
localStorage.clear();
const { renderBoardMenu, setBoardArchiveView } = await import("../../static/js/ui/boards.js");
const { setBoards, setCurrentBoardId, setCurrentUser, isAdmin, isSuperAdmin } =
  await import("../../static/js/domain/store.js");

function setupBoardMenu() {
  document.body.innerHTML = `
    <input id="board-menu-search">
    <ul id="board-menu-list"></ul>
    <p id="board-menu-empty" hidden></p>
    <section id="board-menu-archive-section" hidden>
      <button id="board-menu-archive-toggle"></button>
      <ul id="board-menu-archived-list" hidden></ul>
    </section>
    <footer class="board-menu-footer">
      <button id="board-menu-create"></button>
    </footer>
  `;
}

test("board menu search, board-scoped archive controls and creation", () => {
  setupBoardMenu();
  setCurrentBoardId(1);
  setCurrentUser({ id: 10, role: "admin" });
  assert.equal(isAdmin(), true);
  assert.equal(isSuperAdmin(), false);
  setBoards([
    { id: 1, name: "National Championship", archived: false, can_manage: true },
    { id: 2, name: "Личное", archived: false, can_manage: true },
    { id: 3, name: "Retired board", archived: true, can_manage: true },
  ]);

  const search = document.getElementById("board-menu-search");
  search.value = "national";
  renderBoardMenu();
  assert.equal(document.querySelector(".board-menu-footer").hidden, false);
  assert.deepEqual(
    [...document.querySelectorAll("#board-menu-list .board-menu-item")].map(item => item.textContent),
    ["National Championship"],
  );
  assert.equal(document.querySelector("#board-menu-list .board-menu-item.active").getAttribute("aria-current"), "page");
  assert.equal(document.querySelectorAll("#board-menu-list [data-board-action]").length, 0);
  assert.equal(document.getElementById("board-menu-archive-section").hidden, true);

  search.value = "retired";
  renderBoardMenu();
  // Архив остается отдельным блоком под активными досками.
  assert.equal(document.getElementById("board-menu-archive-section").hidden, false);
  assert.equal(document.getElementById("board-menu-archive-toggle").textContent, "Архив (1)");
  assert.equal(document.getElementById("board-menu-archived-list").hidden, true);
  assert.equal(
    document.getElementById("board-menu-empty").textContent,
    "Нет совпадений среди активных досок.",
  );

  setBoardArchiveView(true);
  assert.equal(document.getElementById("board-menu-archive-section").hidden, false);
  assert.equal(document.getElementById("board-menu-archived-list").hidden, false);
  assert.equal(document.querySelector("#board-menu-archived-list .board-menu-archived-name").textContent, "Retired board");
  assert.equal(document.querySelector("#board-menu-archived-list [data-board-action='restore']").textContent, "Вернуть");
  setBoardArchiveView(false);
  assert.equal(document.getElementById("board-menu-archived-list").hidden, true);

  setCurrentUser({ id: 11, role: "member" });
  setBoards([
    { id: 1, name: "National Championship", archived: false, can_manage: false },
    { id: 2, name: "Личное", archived: false, can_manage: false },
  ]);
  search.value = "";
  renderBoardMenu();
  assert.equal(document.querySelector(".board-menu-footer").hidden, false);
  assert.equal(document.getElementById("board-menu-archive-section").hidden, true);
  assert.equal(
    document.querySelectorAll("#board-menu-list [data-board-action], #board-menu-archived-list [data-board-action]").length,
    0,
  );

  setBoards([
    { id: 5, name: "Моя архивная доска", archived: true, can_manage: true },
  ]);
  renderBoardMenu();
  assert.equal(document.getElementById("board-menu-archive-section").hidden, false);
  setBoardArchiveView(true);
  assert.equal(document.querySelector("#board-menu-archived-list [data-board-action='restore']").textContent, "Вернуть");
  setBoardArchiveView(false);

  setCurrentUser({ id: 12, role: "superadmin" });
  assert.equal(isAdmin(), true);
  assert.equal(isSuperAdmin(), true);
  renderBoardMenu();
  assert.equal(document.querySelector(".board-menu-footer").hidden, false);
});

function setupBoardKeyboardDom() {
  document.body.innerHTML = `
    <button id="board-switch-btn" aria-expanded="false"></button>
    <div id="board-menu" class="hidden">
      <div class="board-menu-panel">
        <input id="board-menu-search">
        <ul id="board-menu-list"></ul>
        <p id="board-menu-empty" hidden></p>
        <section id="board-menu-archive-section" hidden>
          <button id="board-menu-archive-toggle"></button>
          <ul id="board-menu-archived-list" hidden></ul>
        </section>
        <footer class="board-menu-footer">
          <button id="board-menu-create"></button>
        </footer>
        <button id="board-menu-close">×</button>
      </div>
    </div>
    <input id="new-board-name">
    <button id="create-board-btn"></button>
    <div id="toast" class="hidden"></div>
    <div id="confirm-modal" class="modal-overlay hidden">
      <h3 id="confirm-title"></h3>
      <p id="confirm-text"></p>
      <button id="confirm-cancel" class="btn-secondary"></button>
      <button id="confirm-ok" class="btn-delete"></button>
    </div>
  `;
}

test("board menu opens, supports arrow navigation and closes on Escape", async () => {
  setupBoardKeyboardDom();
  setCurrentUser({ id: 10, role: "admin" });
  setBoards([
    { id: 1, name: "Alpha", archived: false, can_manage: true },
    { id: 2, name: "Beta", archived: false, can_manage: true },
  ]);
  setCurrentBoardId(1);

  const { bindBoards } = await import("../../static/js/ui/boards.js");
  bindBoards();
  const button = document.getElementById("board-switch-btn");
  button.click();
  assert.equal(document.getElementById("board-menu").classList.contains("hidden"), false);

  const items = [...document.querySelectorAll("#board-menu-list .board-menu-item")];
  assert.equal(items.length, 2);
  items[0].focus();
  const event = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  document.activeElement.dispatchEvent(event);
  assert.equal(document.activeElement, items[1]);

  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(document.getElementById("board-menu").classList.contains("hidden"), true);
  assert.equal(document.activeElement, button);
});
