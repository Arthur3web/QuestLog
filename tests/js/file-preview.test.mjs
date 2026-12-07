import assert from "node:assert/strict";
import { test } from "node:test";

import { bindFileLightbox, openFileLightbox } from "../../static/js/core/file-preview.js";

function setupDom() {
  document.body.innerHTML = `
    <div id="attachment-lightbox" class="lightbox-overlay hidden">
      <div class="lightbox-content">
        <div class="lightbox-head">
          <span id="lightbox-name"></span>
          <div id="lightbox-edit-actions" hidden>
            <button id="lightbox-cancel-edit"></button>
            <button id="lightbox-save"></button>
          </div>
          <button id="lightbox-edit" hidden></button>
          <button id="lightbox-close"></button>
        </div>
        <img id="lightbox-image" hidden>
        <iframe id="lightbox-frame" hidden></iframe>
        <pre id="lightbox-text" hidden></pre>
        <textarea id="lightbox-editor" hidden></textarea>
      </div>
    </div>
    <div id="toast" class="hidden"></div>
  `;
}

test("редактор и предпросмотр сохраняют одну высоту при открытии и сохранении", async () => {
  setupDom();
  bindFileLightbox();

  const text = document.getElementById("lightbox-text");
  text.getBoundingClientRect = () => ({ height: 194 });

  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    text: async () => "Строка документа",
  });

  try {
    await openFileLightbox({
      url: "/document.txt",
      filename: "document.txt",
      size_bytes: 20,
      editor: {
        load: async () => "Строка документа",
        save: async () => ({ ok: true }),
      },
    });

    document.getElementById("lightbox-edit").click();
    await new Promise(resolve => setTimeout(resolve, 0));

    const editor = document.getElementById("lightbox-editor");
    assert.equal(editor.style.height, "194px");
    assert.equal(text.style.height, "194px");

    document.getElementById("lightbox-save").click();
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.equal(editor.hidden, true);
    assert.equal(text.hidden, false);
    assert.equal(text.style.height, "194px");
  } finally {
    globalThis.fetch = previousFetch;
  }
});
