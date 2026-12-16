// Проверки списка архивных досок в панели проекта.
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

const { renderArchivedBoards } = await import("../../static/js/ui/project-drawer.js");
const { updateBoardArchive } = await import("../../static/js/ui/boards.js");
const store = await import("../../static/js/domain/store.js");
const { setBoards, setCurrentUser } = store;

test("архивные доски показываются в панели проекта с кнопкой восстановления", () => {
  document.body.innerHTML = `
    <section id="project-archived-boards" hidden>
      <ul id="project-archived-list"></ul>
    </section>
  `;
  setCurrentUser({ id: 10, role: "admin" });
  setBoards([
    { id: 1, name: "Active", archived: false, can_manage: true },
    { id: 3, name: "Retired board", archived: true, can_manage: true },
    { id: 4, name: "Чужая архивная", archived: true, can_manage: false },
  ]);

  renderArchivedBoards();
  const block = document.getElementById("project-archived-boards");
  assert.equal(block.hidden, false);
  const rows = [...document.querySelectorAll("#project-archived-list .project-board-member")];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].querySelector(".project-archived-name").textContent, "Retired board");
  const button = rows[0].querySelector("[data-restore-board-id]");
  assert.equal(button.textContent, "Вернуть");
  assert.equal(button.dataset.restoreBoardId, "3");
  assert.match(button.getAttribute("aria-label"), /Retired board/);

  setBoards([{ id: 1, name: "Active", archived: false, can_manage: true }]);
  renderArchivedBoards();
  assert.equal(block.hidden, true);
  assert.equal(document.querySelectorAll("#project-archived-list > *").length, 0);
});

test("восстановление возвращает результат только после подтверждения и успеха", async () => {
  document.body.innerHTML = `
    <div id="confirm-modal" class="modal-overlay hidden">
      <div class="modal" role="alertdialog">
        <h3 id="confirm-title"></h3>
        <p id="confirm-text"></p>
        <button id="confirm-cancel" type="button"></button>
        <button id="confirm-ok" type="button"></button>
      </div>
    </div>
  `;
  setCurrentUser({ id: 10, role: "admin" });
  setBoards([
    { id: 1, name: "Active", archived: false, can_manage: true },
    { id: 3, name: "Retired board", archived: true, can_manage: true },
  ]);

  const cancelled = updateBoardArchive(3, false);
  document.getElementById("confirm-cancel").click();
  assert.equal(await cancelled, false);
  assert.equal(store.boards.find(board => board.id === 3).archived, true);

  let method = "";
  globalThis.fetch = async (url, options) => {
    method = options.method;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({ archived: false }),
    };
  };
  const restored = updateBoardArchive(3, false);
  document.getElementById("confirm-ok").click();
  assert.equal(await restored, true);
  assert.equal(method, "PUT");
  assert.equal(store.boards.find(board => board.id === 3).archived, false);
});
