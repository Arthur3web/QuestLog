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
const { renderBoardMenu } = await import("../../static/js/ui/boards.js");
const { setBoards, setCurrentBoardId, setCurrentUser, isAdmin, isSuperAdmin } =
  await import("../../static/js/domain/store.js");

function setupBoardMenu() {
  document.body.innerHTML = `
    <input id="board-menu-search">
    <ul id="board-menu-list"></ul>
    <p id="board-menu-empty" hidden></p>
    <footer class="board-menu-footer">
      <button id="board-menu-create"></button>
    </footer>
  `;
}

test("board menu shows and filters only active boards", () => {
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

  search.value = "retired";
  renderBoardMenu();
  assert.equal(document.querySelectorAll("#board-menu-list .board-menu-item").length, 0);
  assert.equal(
    document.getElementById("board-menu-empty").textContent,
    "Нет совпадений среди досок.",
  );

  search.value = "";
  renderBoardMenu();
  assert.deepEqual(
    [...document.querySelectorAll("#board-menu-list .board-menu-item")].map(item => item.textContent),
    ["National Championship", "Личное"],
  );

  setCurrentUser({ id: 11, role: "member" });
  setBoards([
    { id: 1, name: "National Championship", archived: false, can_manage: false },
    { id: 2, name: "Личное", archived: false, can_manage: false },
  ]);
  renderBoardMenu();
  assert.equal(document.querySelector(".board-menu-footer").hidden, false);
  assert.equal(document.querySelectorAll("#board-menu-list .board-menu-item").length, 2);

  setBoards([
    { id: 5, name: "Моя архивная доска", archived: true, can_manage: true },
  ]);
  renderBoardMenu();
  assert.equal(document.querySelectorAll("#board-menu-list .board-menu-item").length, 0);
  assert.equal(document.getElementById("board-menu-empty").textContent, "Нет досок.");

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
