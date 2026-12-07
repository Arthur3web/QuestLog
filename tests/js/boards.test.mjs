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
    <section id="board-menu-archive-section" hidden>
      <button id="board-menu-archive-toggle"></button>
      <ul id="board-menu-archived-list" hidden></ul>
    </section>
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

  search.value = "retired";
  renderBoardMenu();
  assert.equal(document.getElementById("board-menu-archive-section").hidden, false);
  assert.equal(document.getElementById("board-menu-archived-list").hidden, false);
  assert.equal(document.querySelector("#board-menu-archived-list .board-menu-archived-name").textContent, "Retired board");
  assert.equal(document.querySelector("#board-menu-archived-list [data-board-action='restore']").textContent, "Вернуть");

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
  assert.equal(document.querySelector("#board-menu-archived-list [data-board-action='restore']").textContent, "Вернуть");

  setCurrentUser({ id: 12, role: "superadmin" });
  assert.equal(isAdmin(), true);
  assert.equal(isSuperAdmin(), true);
  renderBoardMenu();
  assert.equal(document.querySelector(".board-menu-footer").hidden, false);
});
