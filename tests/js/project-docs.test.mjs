import assert from "node:assert/strict";
import { test } from "node:test";

import { bindProjectDocs } from "../../static/js/ui/project-docs.js";

function setupDom() {
  document.body.innerHTML = `
    <div id="doc-actions-sheet"></div>
    <div id="pane-docs"></div>
    <button id="docs-add-open" aria-expanded="false"></button>
    <div id="docs-add-options" hidden>
      <button id="docs-new-open"></button>
      <label class="project-upload">
        <input id="docs-file-input" type="file" multiple>
      </label>
    </div>
    <form id="docs-new-form" hidden>
      <input id="docs-new-name">
      <textarea id="docs-new-content"></textarea>
      <button id="docs-new-cancel" type="button"></button>
      <button id="docs-new-submit" type="submit"></button>
    </form>
  `;
}

test("добавление документа предлагает загрузку файла или создание заметки", () => {
  setupDom();
  bindProjectDocs();

  const addButton = document.getElementById("docs-add-open");
  const options = document.getElementById("docs-add-options");
  const form = document.getElementById("docs-new-form");

  assert.equal(options.hidden, true);
  addButton.click();
  assert.equal(options.hidden, false);
  assert.equal(addButton.getAttribute("aria-expanded"), "true");

  document.getElementById("docs-new-open").click();
  assert.equal(options.hidden, true);
  assert.equal(form.hidden, false);
  assert.equal(addButton.hidden, true);

  document.getElementById("docs-new-cancel").click();
  assert.equal(form.hidden, true);
  assert.equal(addButton.hidden, false);
});

test("закрытие выбора файла сворачивает варианты добавления", () => {
  setupDom();
  bindProjectDocs();

  const addButton = document.getElementById("docs-add-open");
  const options = document.getElementById("docs-add-options");
  addButton.click();
  document.getElementById("docs-file-input").dispatchEvent(
    new Event("change", { bubbles: true }),
  );

  assert.equal(options.hidden, true);
  assert.equal(addButton.getAttribute("aria-expanded"), "false");
});
