// ==========================================================
// Тонкая обёртка над fetch. Все запросы к backend идут через
// неё, поэтому точку логирования/обработки ошибок можно
// добавить в одном месте.
// ==========================================================

// Сессия истекла или учётную запись отключили: один раз
// возвращаемся к экрану входа, а не сыплем ошибками в каждом
// запросе, который ещё летит параллельно.
let sessionExpired = false;

async function json(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch (e) {
      payload = null;
    }
  }
  if (!res.ok) {
    // Сервер отдаёт ошибку как {"error": "..."}. В сыром теле JSON кириллица
    // экранирована (\u0414...), поэтому искать по нему причину бесполезно —
    // отдаём наружу именно текст ошибки.
    const isHtml = /^\s*<!doctype html|^\s*<html[\s>]/i.test(text);
    const rawMessage = payload && payload.error
      ? payload.error
      : isHtml || !text.trim()
        ? `${res.status} ${res.statusText}`.trim()
        : text.trim();
    const message = rawMessage.length > 240
      ? `${rawMessage.slice(0, 237)}…`
      : rawMessage;
    const err = new Error(message);
    err.status = res.status;
    // 401 на самой форме входа — это «неверная почта или пароль», а не
    // истёкшая сессия: перезагрузка стёрла бы сообщение об ошибке.
    if (res.status === 401 && !sessionExpired && url !== "/api/auth/login") {
      sessionExpired = true;
      window.location.reload();
    }
    throw err;
  }
  return payload;
}

export const API = {
  get(url) {
    return json(url);
  },
  post(url, body) {
    return json(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  },
  put(url, body) {
    return json(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  },
  del(url) {
    return json(url, { method: "DELETE" });
  },
  // Загрузка файла идёт через FormData, поэтому Content-Type
  // НЕ выставляем — браузер подставит boundary сам.
  upload(url, formData) {
    return fetch(url, { method: "POST", body: formData });
  },
};
