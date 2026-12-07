import assert from "node:assert/strict";
import { test } from "node:test";

import { confirmDialog } from "../../static/js/core/modal.js";

test("confirmation can emphasize a name without interpreting it as HTML", async () => {
  document.body.innerHTML = `
    <div id="confirm-modal" class="modal-overlay hidden">
      <div class="modal confirm-modal" role="alertdialog">
        <div class="modal-header"><h3 id="confirm-title"></h3></div>
        <div class="modal-body"><p id="confirm-text"></p></div>
        <div class="modal-footer">
          <button id="confirm-cancel" type="button">Отмена</button>
          <button id="confirm-ok" type="button">Продолжить</button>
        </div>
      </div>
    </div>
  `;

  const name = "Генерация <ИИ>";
  const message = `Архивировать доску «${name}»?`;
  const result = confirmDialog(message, { emphasize: name });
  const text = document.getElementById("confirm-text");

  assert.equal(text.textContent, message);
  assert.equal(text.querySelector("strong").textContent, name);
  assert.equal(text.querySelector("img"), null);

  document.getElementById("confirm-cancel").click();
  assert.equal(await result, false);
});
