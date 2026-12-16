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
const { setBoards, setCurrentUser } = await import("../../static/js/domain/store.js");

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
