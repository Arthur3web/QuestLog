import { byId } from "../core/dom.js";

export function bindMobileShell() {
  const media = window.matchMedia("(max-width: 720px)");
  const toggle = byId("mobile-tools-toggle");
  const panel = byId("mobile-tools-panel");
  const backdrop = byId("mobile-tools-backdrop");
  const actions = byId("footer-actions");
  const secondaryControls = ["new-board-btn", "bulk-move-btn"].map(id => {
    const element = byId(id);
    const placeholder = document.createComment(`mobile location for ${id}`);
    element.before(placeholder);
    return { element, placeholder };
  });

  function setOpen(open, returnFocus = true) {
    const mobile = media.matches;
    if (open && !mobile) return;
    panel.hidden = !open;
    panel.inert = !open;
    backdrop.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
    } else {
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
    }
    if (open) byId("mobile-tools-close").focus();
    else if (returnFocus && mobile) toggle.focus();
  }

  function syncLayout() {
    if (media.matches) {
      const active = document.activeElement;
      secondaryControls.forEach(({ element }) => actions.append(element));
      toggle.hidden = false;
      panel.hidden = true;
      panel.inert = true;
      backdrop.hidden = true;
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
      toggle.setAttribute("aria-expanded", "false");
      if (panel.contains(active) || secondaryControls.some(({ element }) => element === active)) {
        toggle.focus();
      }
    } else {
      const active = document.activeElement;
      const focusWillBeHidden = panel.contains(active) || active === toggle;
      setOpen(false, false);
      secondaryControls.forEach(({ element, placeholder }) => {
        placeholder.before(element);
      });
      toggle.hidden = true;
      panel.hidden = false;
      panel.inert = false;
      backdrop.hidden = true;
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
      if (focusWillBeHidden) byId("board-switch-btn").focus();
    }
  }

  toggle.addEventListener("click", () => setOpen(panel.hidden));
  byId("mobile-tools-close").addEventListener("click", () => setOpen(false));
  backdrop.addEventListener("click", () => setOpen(false));
  panel.addEventListener("click", event => {
    const button = event.target.closest("button");
    // На мобильном тап по действию в выезжающей панели закрывает её. На
    // десктопе та же панель — постоянно видимая часть футера, и закрывать
    // её нельзя: вместе с ней пропадают «Мои задачи», «Выйти» и копии.
    // Селектор — не действие: он раскрывает меню, а панель должна остаться.
    if (button && !button.closest(".select-picker")
        && button.id !== "mobile-tools-close" && media.matches) {
      setOpen(false);
    }
  }, true);
  document.addEventListener("keydown", event => {
    if (panel.hidden || !media.matches) return;
    if (event.key === "Escape") {
      // Открытое меню селектора закрывается первым; панель остаётся.
      if (document.querySelector(".select-picker-popup:not([hidden])")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [...panel.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter(element => element.getClientRects().length > 0);
    if (!focusable.length) {
      event.preventDefault();
      byId("mobile-tools-close").focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }, true);

  media.addEventListener("change", syncLayout);
  syncLayout();
}
