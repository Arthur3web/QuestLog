// ==========================================================
// Скачивание файлов: один путь для досье, документов проекта
// и вложений задач.
//
// Простая <a download> молчит, когда что-то пошло не так: браузер
// уходит на страницу с текстом ошибки, а в окне приложения не
// происходит вообще ничего — со стороны это выглядит как «кнопка не
// работает». Поэтому файл сначала забирается fetch'ем: так видно и
// отказ сервера, и обрыв сети, и только готовый blob отдаётся браузеру.
// ==========================================================

import { showToast } from "./toast.js";

// Имя файла берём из Content-Disposition. Сервер присылает и ASCII-вариант,
// и filename*=UTF-8''… с кириллицей — второй точнее, поэтому он первый.
function filenameFromResponse(response, fallback) {
  const header = response.headers.get("content-disposition") || "";
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ""));
    } catch (e) {
      // Битая кодировка — ниже попробуем обычный filename.
    }
  }
  const plain =
    /filename\s*=\s*"([^"]*)"/i.exec(header) || /filename\s*=\s*([^;]+)/i.exec(header);
  const name = plain ? plain[1].trim() : "";
  return name || fallback || "файл";
}

// Причина отказа словами: сервер отвечает {"error": "..."}, но на 404
// или 500 может прийти и обычная HTML-страница.
async function errorMessage(response) {
  try {
    const payload = await response.json();
    if (payload && payload.error) return payload.error;
  } catch (e) {
    // Не JSON — значит, страница ошибки; хватит кода ответа.
  }
  return `сервер ответил ${response.status}`;
}

// busy — кнопка или ссылка, которую надо погасить на время подготовки:
// нажатие должно быть видно сразу, а не только когда появится файл.
export async function downloadFile(url, { filename, busy, pending, success, fetchOptions = {} } = {}) {
  const button = busy || null;
  const saved = button
    ? { disabled: button.disabled, aria: button.getAttribute("aria-disabled") }
    : null;

  if (button) {
    button.classList.add("is-downloading");
    button.setAttribute("aria-disabled", "true");
    button.setAttribute("aria-busy", "true");
    if ("disabled" in button) button.disabled = true;
  }
  showToast(pending || "Готовим файл…");

  try {
    const response = await fetch(url, fetchOptions);
    if (!response.ok) throw new Error(await errorMessage(response));
    const blob = await response.blob();
    const name = filename || filenameFromResponse(response, "");
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Ссылку отпускаем с запасом: в окне приложения сохранение начинается
    // только после диалога выбора папки, и ранний revoke оборвал бы файл.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 5 * 60 * 1000);
    showToast(success || `Файл «${name}» скачан`);
    return true;
  } catch (error) {
    console.error(`[QuestLog] Не удалось скачать ${url}:`, error);
    const reason = error && error.message ? error.message : String(error);
    showToast(`Не удалось скачать файл: ${reason}`);
    return false;
  } finally {
    if (button) {
      button.classList.remove("is-downloading");
      button.removeAttribute("aria-busy");
      if (saved.aria === null) button.removeAttribute("aria-disabled");
      else button.setAttribute("aria-disabled", saved.aria);
      if ("disabled" in button) button.disabled = saved.disabled;
    }
  }
}
