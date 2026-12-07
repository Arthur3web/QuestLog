import assert from "node:assert/strict";
import { test } from "node:test";

globalThis.localStorage = window.localStorage;

const { ensureAuthenticated, renderSessionUser } =
  await import("../../static/js/ui/auth.js");
const { setCurrentUser } = await import("../../static/js/domain/store.js");

test("Personal opens directly into the local profile without account actions", async () => {
  document.body.innerHTML = `
    <section id="auth-screen" hidden></section>
    <h1 id="auth-title"></h1>
    <span id="app-product-name"></span>
    <span id="current-user-name"></span>
    <button id="manage-users-btn"></button>
    <button id="backup-open-btn"></button>
    <button id="change-password-btn"></button>
    <button id="logout-btn"></button>
    <div id="footer-logout-group"></div>
    <span id="identity-label-desktop"></span>
    <span id="identity-label-mobile"></span>
  `;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    edition: "personal",
    authenticated: true,
    needs_setup: false,
    user: { id: 1, name: "Я", role: "superadmin" },
  }), { status: 200 });

  try {
    const user = await ensureAuthenticated();
    setCurrentUser(user);
    renderSessionUser();

    assert.equal(document.getElementById("auth-screen").hidden, true);
    assert.equal(document.getElementById("auth-title").textContent, "QuestLog Personal");
    assert.equal(document.getElementById("current-user-name").textContent, "Я");
    assert.equal(document.getElementById("change-password-btn").hidden, true);
    assert.equal(document.getElementById("logout-btn").hidden, true);
    assert.equal(document.getElementById("footer-logout-group").hidden, true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
