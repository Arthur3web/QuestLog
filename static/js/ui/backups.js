import { showToast } from "../core/toast.js";
import { confirmDialog, hideModal, showModal } from "../core/modal.js";

async function responseError(response) {
  try {
    const payload = await response.json();
    return payload.error || `Ошибка сервера: ${response.status}`;
  } catch {
    return `Ошибка сервера: ${response.status}`;
  }
}

async function loadAutomaticBackups() {
  const select = document.getElementById("backup-auto-select");
  const restoreButton = document.getElementById("backup-auto-restore-btn");
  const empty = document.getElementById("backup-auto-empty");
  select.replaceChildren();
  restoreButton.disabled = true;
  empty.hidden = true;
  try {
    const response = await fetch("/api/backups");
    if (!response.ok) throw new Error(await responseError(response));
    const backups = await response.json();
    for (const backup of backups) {
      const option = document.createElement("option");
      option.value = backup.name;
      option.textContent = `${backup.date} · ${formatSize(backup.size_bytes)}`;
      select.append(option);
    }
    empty.hidden = backups.length > 0;
    restoreButton.disabled = backups.length === 0;
  } catch (error) {
    empty.hidden = false;
    empty.textContent = error.message || "Не удалось загрузить список копий";
  }
}

function formatSize(size) {
  if (size < 1024) return `${size} Б`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} КБ`;
  return `${(size / 1024 / 1024).toFixed(1)} МБ`;
}

async function downloadBackup(button) {
  button.disabled = true;
  try {
    const response = await fetch("/api/backups", { method: "POST" });
    if (!response.ok) throw new Error(await responseError(response));
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "QuestLog-backup.zip";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Резервная копия скачана");
  } catch (error) {
    showToast(error.message || "Не удалось создать резервную копию");
  } finally {
    button.disabled = false;
  }
}

async function restoreBackup(source, restoreButton, fileInput = null) {
  const confirmed = await confirmDialog(
    "Текущие данные будут заменены выбранной копией. Перед восстановлением QuestLog сохранит текущие данные в отдельную копию.",
    {
      title: "Восстановление",
      okLabel: "Восстановить",
      danger: true,
      deleteAction: false,
    },
  );
  if (!confirmed) {
    if (fileInput) fileInput.value = "";
    return;
  }

  restoreButton.disabled = true;
  try {
    const options = source instanceof File
      ? (() => {
          const form = new FormData();
          form.append("file", source);
          return { method: "POST", body: form };
        })()
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ backup_name: source }),
        };
    const response = await fetch("/api/backups/restore", options);
    if (!response.ok) throw new Error(await responseError(response));
    hideModal("backup-modal");
    showToast("Данные восстановлены; приложение перезагружается");
    setTimeout(() => window.location.reload(), 500);
  } catch (error) {
    showToast(error.message || "Не удалось восстановить резервную копию");
  } finally {
    restoreButton.disabled = false;
    if (fileInput) fileInput.value = "";
  }
}

export function bindBackups() {
  const openButton = document.getElementById("backup-open-btn");
  const downloadButton = document.getElementById("backup-download-btn");
  const restoreButton = document.getElementById("backup-auto-restore-btn");
  const fileInput = document.getElementById("backup-file-input");
  if (!openButton || !downloadButton || !restoreButton || !fileInput) return;

  openButton.addEventListener("click", () => {
    showModal("backup-modal");
    loadAutomaticBackups();
  });
  downloadButton.addEventListener("click", () => downloadBackup(downloadButton));
  restoreButton.addEventListener("click", () => {
    const name = document.getElementById("backup-auto-select").value;
    if (name) restoreBackup(name, restoreButton);
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) restoreBackup(file, downloadButton, fileInput);
  });
}
