// ==========================================================
// Документы проекта: хранилище файлов конкретной доски.
//
// Загрузка — выбором файла или перетаскиванием в панель, просмотр —
// тем же встроенным просмотрщиком, что и у вложений задачи
// (core/file-preview.js): поддерживаемые форматы открываются прямо
// здесь, неподдерживаемые — отдаются на скачивание.
// ==========================================================

import { API } from "../core/api.js";
import { byId, escapeHtml } from "../core/dom.js";
import { downloadFile } from "../core/download.js";
import { ICONS } from "../core/icons.js";
import { openFileLightbox, previewKind } from "../core/file-preview.js";
import { formatSize } from "../core/format.js";
import { closeOverlay, confirmDialog, openOverlay } from "../core/modal.js";
import { showToast } from "../core/toast.js";

// Совпадает с лимитом запроса на сервере (MAX_UPLOAD_MB).
const MAX_UPLOAD_MB = 25;

let ctx = null;
let uploading = false;
let activeDocAction = null;

function isCompactLayout() {
  return window.matchMedia("(max-width: 720px)").matches;
}

function downloadUrl(doc) {
  return `/api/project-documents/${doc.id}/download`;
}

function setStatus(text) {
  const status = byId("docs-status");
  status.hidden = !text;
  status.textContent = text || "";
}

function formatStamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ru-RU", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

// Подпись типа: показываем, умеет ли приложение открыть такой файл.
function previewLabel(kind) {
  if (kind === "image") return "Картинка";
  if (kind === "pdf") return "PDF";
  if (kind === "text") return "Текст";
  return "Файл"; // формат приложение не показывает — остаётся скачать
}

// ------------------------------------------------------------
// Загрузка
// ------------------------------------------------------------
async function uploadFiles(files) {
  if (!ctx || uploading) return;
  const list = Array.from(files || []).filter(f => f && f.name);
  if (!list.length) return;

  uploading = true;
  byId("docs-file-input").disabled = true;
  document.querySelector("#pane-docs .project-upload").classList.add("disabled");

  let failed = 0;
  let tooBig = 0;
  for (let i = 0; i < list.length; i += 1) {
    setStatus(`Загрузка ${i + 1} из ${list.length}: ${list[i].name}`);
    const formData = new FormData();
    formData.append("file", list[i]);
    try {
      const res = await API.upload(`/api/boards/${ctx.boardId}/documents`, formData);
      if (!res.ok) {
        // 413 — тело запроса больше лимита; остальные файлы могли загрузиться.
        if (res.status === 413) tooBig += 1;
        else failed += 1;
      }
    } catch (e) {
      failed += 1;
    }
  }

  uploading = false;
  byId("docs-file-input").disabled = false;
  document.querySelector("#pane-docs .project-upload").classList.remove("disabled");
  setStatus("");
  try {
    await ctx.reload();
  } catch (error) {
    console.error("[QuestLog] Файлы загружены, но список документов не обновился:", error);
    showToast("Файлы загружены, но список документов не удалось обновить");
    return;
  }

  if (!failed && !tooBig) showToast(list.length > 1 ? `Загружено файлов: ${list.length}` : "Файл загружен");
  else if (failed && tooBig) showToast(`Не загружено файлов: ${failed + tooBig}. Лимит одного файла — ${MAX_UPLOAD_MB} МБ`);
  else if (tooBig) showToast(`Файл больше лимита ${MAX_UPLOAD_MB} МБ — не загружен`);
  else showToast(`Не удалось загрузить файлов: ${failed}`);
}

// ------------------------------------------------------------
// Открытие файла: превью или скачивание
// ------------------------------------------------------------
// Скачивание идёт через core/download.js: оно показывает, что нажатие
// принято, и говорит тостом, если сервер отказал. window.open здесь не
// годится — при ответе inline вкладка оставалась бы висеть с файлом.
function downloadDocument(doc, button) {
  return downloadFile(downloadUrl(doc), {
    filename: doc.filename,
    busy: button,
    pending: `Скачиваем «${doc.filename}»…`,
    success: `Файл «${doc.filename}» скачан`,
  });
}

async function deleteDocument(doc) {
  const ok = await confirmDialog(
    `Удалить документ «${doc.filename}»?`,
    { title: "Удалить документ", okLabel: "Удалить" },
  );
  if (!ok) return;
  try {
    await API.del(`/api/project-documents/${doc.id}`);
    await ctx.reload();
    showToast("Документ удалён");
  } catch (error) {
    showToast(`Не удалось удалить документ: ${error.message || error}`);
  }
}

function closeDocActionSheet() {
  const sheet = byId("doc-actions-sheet");
  if (sheet.classList.contains("hidden")) return;
  closeOverlay(sheet);
  activeDocAction = null;
}

function openDocActionSheet(doc, row, button) {
  activeDocAction = { doc, row };
  byId("doc-actions-filename").textContent = doc.filename;
  const sheet = byId("doc-actions-sheet");
  sheet.querySelector('[data-doc-action="open"]').hidden = !doc.preview;
  button.focus();
  openOverlay("doc-actions-sheet", () => { activeDocAction = null; });
}

function openDoc(doc) {
  const url = downloadUrl(doc);
  if (!doc.preview) {
    downloadDocument(doc);
    return;
  }
  openFileLightbox({
    url,
    filename: doc.filename,
    size_bytes: doc.size_bytes,
    // Правится только текст, и только свой: отпечаток файла не даст
    // затереть правку, сделанную снаружи, пока документ был открыт.
    editor: doc.preview === "text" ? documentEditor(doc) : null,
  }).then((shown) => {
    // Клик по строке не должен ничего не делать: если превью не вышло,
    // честно говорим об этом и отдаём файл на скачивание.
    if (shown) return;
    showToast("Файл слишком большой для предпросмотра — скачиваем его");
    downloadDocument(doc);
  }).catch((error) => {
    console.error("[QuestLog] Не удалось открыть документ проекта:", error);
    showToast(`Не удалось открыть документ: ${error.message || error}`);
  });
}

function documentEditor(doc) {
  // Отпечаток файла запоминаем при входе в правку и сверяем с ним при
  // сохранении: если файл трогали мимо приложения, сервер ответит 409
  // вместо того, чтобы молча затереть чужую правку.
  let stamp = null;
  return {
    async load() {
      const data = await API.get(`/api/project-documents/${doc.id}/content`);
      stamp = data.stamp;
      return data.text;
    },
    async save(text) {
      let updated;
      try {
        updated = await API.put(`/api/project-documents/${doc.id}/content`, { text, stamp });
      } catch (e) {
        showToast(e.status === 409
          ? "Файл изменился на диске — закройте и откройте заново"
          : `Не удалось сохранить документ: ${e.message || e}`);
        return { error: true };
      }
      showToast(`«${updated.filename}» сохранён`);
      if (ctx) {
        try {
          await ctx.reload();
        } catch (e) {
          console.error("[QuestLog] Документ сохранён, но список документов не обновился:", e);
          showToast("Документ сохранён, но список не удалось обновить");
        }
      }
      return { ok: true };
    },
  };
}

// ------------------------------------------------------------
// Переименование прямо в строке (как у подзадач и комментариев)
// ------------------------------------------------------------
// Правка идёт в той же строке, без рамки: иначе строка растёт и кнопки
// справа уезжают вниз. Пока имя правится, карандаш становится галочкой —
// сохранить видно мышью, а не только по Enter, — и подпись с типом и
// размером подменяется подсказкой про клавиши: обе строки одной высоты.
//
// Правится только имя без расширения: расширение показывается рядом
// неприкосновенным текстом. Иначе можно назвать картинку «смета.txt» —
// содержимое останется картинкой, а подпись и просмотрщик соврут.
let activeRename = null;

function splitExtension(filename) {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return [filename, ""];
  return [filename.slice(0, dot), filename.slice(dot)];
}

function startRename(doc, row) {
  const nameNode = row.querySelector(".doc-name");
  if (!nameNode || row.querySelector(".doc-rename-input")) return;

  const metaNode = row.querySelector(".doc-meta");
  const renameBtn = row.querySelector(".doc-rename");
  const openTitle = renameBtn.getAttribute("title");
  const [baseName, extension] = splitExtension(doc.filename);
  row.classList.add("is-renaming");

  const wrap = document.createElement("span");
  wrap.className = "doc-rename-wrap";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "doc-rename-input";
  input.value = baseName;
  input.spellcheck = false;
  wrap.appendChild(input);

  if (extension) {
    const suffix = document.createElement("span");
    suffix.className = "doc-rename-ext";
    suffix.textContent = extension;
    wrap.appendChild(suffix);
  }
  nameNode.replaceWith(wrap);

  const hint = document.createElement("span");
  hint.className = "doc-meta doc-rename-hint";
  hint.textContent = "Enter — сохранить, Esc — отмена";
  metaNode.replaceWith(hint);

  renameBtn.innerHTML = ICONS.check;
  renameBtn.title = "Сохранить (Enter)";
  renameBtn.setAttribute("aria-label", "Сохранить");
  input.focus();
  input.select();

  let settled = false;
  const finish = (save) => {
    if (settled) return;
    settled = true;
    activeRename = null;
    row.classList.remove("is-renaming");
    const name = input.value.trim();
    // Строку возвращаем в исходный вид в любом случае: после Esc поле иначе
    // осталось бы висеть, а карандаш — не на что было бы нажать.
    wrap.replaceWith(nameNode);
    hint.replaceWith(metaNode);
    renameBtn.innerHTML = ICONS.edit;
    renameBtn.title = openTitle;
    renameBtn.setAttribute("aria-label", "Переименовать");
    if (!save) renameBtn.focus();
    if (!save || !name || name === baseName) return;
    // Из поля правится только имя, но человек вполне может вставить
    // «протокол.txt» целиком. Приклеивать расширение к такому нельзя —
    // вышло бы «протокол.txt.png». Отбрасываем хвост, только если он
    // похож на настоящий тип файла, иначе это часть имени («схема.2»).
    const [typedBase, typedExt] = splitExtension(name);
    const cleanBase = typedExt && previewKind(`x${typedExt}`) ? typedBase : name;
    API.put(`/api/project-documents/${doc.id}`, { filename: cleanBase + extension })
      .then(() => { showToast("Файл переименован"); return ctx.reload(); })
      .catch((e) => showToast(String(e.message || e).includes("уже есть")
        ? "Документ с таким именем уже есть"
        : `Не удалось переименовать файл: ${e.message || e}`));
  };

  activeRename = { row, save: () => finish(true) };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); return; }
    if (e.key !== "Escape") return;
    e.preventDefault();
    // Гасим событие: дальше по документу его слушает панель проекта, и без
    // этого Escape отменял бы правку и закрывал ящик целиком.
    e.stopPropagation();
    input.value = baseName;
    finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

// ------------------------------------------------------------
// Список файлов
// ------------------------------------------------------------
function renderRow(doc) {
  const row = document.createElement("div");
  row.className = "doc-item";
  const canPreview = Boolean(doc.preview);

  // Слева — только то, что действительно открывается: у превьюиваемых файлов
  // это кнопка-глаз. Скачивание уже есть справа отдельной кнопкой, поэтому
  // для файлов без превью слева стоит знак «файл» — без рамки и без курсора.
  const mark = canPreview
    ? `<button type="button" class="doc-open" title="Открыть в приложении" aria-label="Открыть">${ICONS.eye}</button>`
    : `<span class="doc-file-mark" title="Формат приложение не показывает — остаётся скачать">${ICONS.file}</span>`;

  row.innerHTML = `
    ${mark}
    <div class="doc-main">
      <span class="doc-name" title="${escapeHtml(doc.filename)}">${escapeHtml(doc.filename)}</span>
      <span class="doc-meta">${escapeHtml(previewLabel(doc.preview))} · ${escapeHtml(formatSize(doc.size_bytes))} · ${escapeHtml(formatStamp(doc.updated_at))}</span>
    </div>
    <button type="button" class="doc-action-menu" aria-label="Действия с файлом: ${escapeHtml(doc.filename)}">
      ${ICONS.more}
    </button>
    <div class="doc-actions">
      <button type="button" class="preview-btn doc-rename" title="Переименовать" aria-label="Переименовать">${ICONS.edit}</button>
      <a class="preview-btn doc-download" href="${downloadUrl(doc)}" title="Скачать" aria-label="Скачать">${ICONS.download}</a>
      <button type="button" class="remove-btn doc-delete" title="Удалить" aria-label="Удалить">${ICONS.close}</button>
    </div>
  `;

  if (canPreview) row.querySelector(".doc-open").addEventListener("click", () => openDoc(doc));
  row.querySelector(".doc-action-menu").addEventListener("click", event => {
    event.stopPropagation();
    if (isCompactLayout()) openDocActionSheet(doc, row, event.currentTarget);
  });
  const renameBtn = row.querySelector(".doc-rename");
  // Клик по кнопке не должен снимать фокус с поля: иначе blur сохранил бы
  // имя, а следующий обработчик тут же открыл бы правку заново.
  renameBtn.addEventListener("mousedown", (e) => e.preventDefault());
  renameBtn.addEventListener("click", () => {
    if (activeRename && activeRename.row === row) { activeRename.save(); return; }
    startRename(doc, row);
  });
  // Ссылка остаётся ссылкой (без JS она просто скачает файл), но клик
  // перехватываем: так видно нажатие и слышно причину отказа.
  row.querySelector(".doc-download").addEventListener("click", (event) => {
    event.preventDefault();
    downloadDocument(doc, event.currentTarget);
  });
  row.querySelector(".doc-delete").addEventListener("click", () => deleteDocument(doc));

  return row;
}

export function renderProjectDocs(pane, context) {
  ctx = context;
  const list = byId("docs-list");
  if (!list) return;

  list.innerHTML = "";

  if (!context.data.documents.length) {
    list.innerHTML = `
      <div class="project-empty">
        <p>Документов пока нет.</p>
        <p class="hint-text">Создайте заметку или загрузите файл проекта — например, схему, смету или договор. Документы хранятся в папке этой доски и не привязаны к задачам.</p>
      </div>`;
    return;
  }
  context.data.documents.forEach(doc => list.appendChild(renderRow(doc)));
}

// ------------------------------------------------------------
// Привязка (один раз на старте)
// ------------------------------------------------------------
export function bindProjectDocs() {
  const sheet = byId("doc-actions-sheet");
  sheet.querySelectorAll("[data-doc-action-close]").forEach(button => {
    button.addEventListener("click", () => closeDocActionSheet());
  });
  sheet.addEventListener("click", event => {
    const button = event.target.closest("[data-doc-action]");
    if (!button || !activeDocAction) return;
    const { doc, row } = activeDocAction;
    const action = button.dataset.docAction;
    closeDocActionSheet();
    if (action === "open") openDoc(doc);
    // Кнопка в строке остаётся видимой, поэтому гасим именно её.
    else if (action === "download") downloadDocument(doc, row.querySelector(".doc-download"));
    else if (action === "rename") startRename(doc, row);
    else if (action === "delete") deleteDocument(doc);
  });
  const input = byId("docs-file-input");
  const addOpen = byId("docs-add-open");
  const addOptions = byId("docs-add-options");
  const closeAddOptions = () => {
    addOptions.hidden = true;
    addOpen.setAttribute("aria-expanded", "false");
  };
  addOpen.addEventListener("click", () => {
    addOptions.hidden = !addOptions.hidden;
    addOpen.setAttribute("aria-expanded", String(!addOptions.hidden));
  });
  input.addEventListener("change", (e) => {
    const files = Array.from(e.target.files);
    e.target.value = ""; // чтобы повторный выбор того же файла сработал
    closeAddOptions();
    uploadFiles(files);
  });

  // Текстовую заметку можно создать здесь, а обычные документы — загрузить
  // файлом из того же действия «Добавить документ».
  const newForm = byId("docs-new-form");
  const newName = byId("docs-new-name");
  const newContent = byId("docs-new-content");
  const newOpen = byId("docs-new-open");
  const closeNewForm = () => {
    newForm.hidden = true;
    addOpen.hidden = false;
    newName.value = "";
    newContent.value = "";
  };
  newOpen.addEventListener("click", () => {
    closeAddOptions();
    newForm.hidden = false;
    addOpen.hidden = true;
    newName.focus();
  });
  // Escape закрывает форму и возвращает фокус на кнопку, её открывшую.
  // stopPropagation обязателен: дальше по документу слушает панель проекта,
  // и без него закрылся бы ещё и ящик целиком.
  newForm.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    closeNewForm();
    addOpen.focus();
  });
  byId("docs-new-cancel").addEventListener("click", closeNewForm);
  newForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!ctx) return;
    const name = newName.value.trim();
    if (!name) {
      newName.setCustomValidity("Введите название документа");
      newName.reportValidity();
      newName.addEventListener("input", () => newName.setCustomValidity(""), { once: true });
      return;
    }
    const submit = byId("docs-new-submit");
    submit.disabled = true;
    let doc;
    try {
      doc = await API.post(`/api/boards/${ctx.boardId}/documents/text`, {
        filename: name,
        text: newContent.value,
      });
    } catch (err) {
      const message = String(err.message || err);
      showToast(message.includes("уже есть") ? "Документ с таким именем уже есть"
        : `Не удалось создать документ: ${message}`);
      submit.disabled = false;
      return;
    }
    closeNewForm();
    try {
      await ctx.reload();
      showToast(`Документ «${doc.filename}» создан`);
    } catch (error) {
      console.error("[QuestLog] Документ создан, но список не обновился:", error);
      showToast("Документ создан, но список не удалось обновить");
    } finally {
      submit.disabled = false;
    }
  });

  // Перетаскивание файлов в панель документов.
  const pane = byId("pane-docs");
  const hasFiles = e => Array.from(e.dataTransfer ? e.dataTransfer.types : []).includes("Files");

  // Файлы гасим на уровне документа: иначе браузер откроет перетащенный
  // файл вместо страницы приложения. Само событие drop гасим только
  // внутри панели — перетаскивание карточек по доске должно работать.
  document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener("drop", (e) => { if (hasFiles(e)) e.preventDefault(); });

  pane.addEventListener("dragover", (e) => {
    if (!hasFiles(e) || uploading) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    pane.classList.add("drop-active");
  });
  pane.addEventListener("dragleave", (e) => {
    // dragleave приходит и при переходе между элементами внутри панели,
    // поэтому снимаем подсветку, только когда курсор ушёл из панели.
    if (!pane.contains(e.relatedTarget)) pane.classList.remove("drop-active");
  });
  pane.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    pane.classList.remove("drop-active");
    uploadFiles(e.dataTransfer.files);
  });
}