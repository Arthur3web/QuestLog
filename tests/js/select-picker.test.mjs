import assert from "node:assert/strict";
import { test } from "node:test";
import { enhanceSelect, syncSelect, computePickerPosition } from "../../static/js/ui/select-picker.js";

const controllers = [];

function makeSelect(values = ["", "low", "medium", "high"]) {
  const select = document.createElement("select");
  select.id = "test-select";
  select.setAttribute("aria-label", "priority");
  values.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = v === "" ? "empty" : v;
    select.appendChild(opt);
  });
  select.value = "";
  document.body.appendChild(select);
  return select;
}

function enhance(select, config = {}) {
  const c = enhanceSelect(select, config);
  controllers.push(c);
  return c;
}

function cleanup() {
  while (controllers.length) {
    try { controllers.pop().destroy(); } catch (e) {}
  }
  document.body.innerHTML = "";
}

function triggerOf(select) {
  return select.parentElement.querySelector('[data-testid="select-picker-trigger"]');
}

function popup() {
  return document.querySelector('[data-testid="select-picker-popup"]');
}

test("opens, shows options and positions popup", () => {
  const select = makeSelect();
  enhance(select, {});
  const trigger = triggerOf(select);
  trigger.click();
  const p = popup();
  assert.equal(p.hidden, false, "popup should open");
  const opts = p.querySelectorAll('[data-testid="select-picker-option"]');
  assert.equal(opts.length, 4, "should render all options");
  assert.deepEqual([...opts].map((o) => o.dataset.value), ["", "low", "medium", "high"]);
  assert.ok(p.style.maxHeight && p.style.maxHeight !== "0px", "popup should have non-zero maxHeight");
  cleanup();
});

test("popup width matches trigger when no minimum width is configured", () => {
  const select = makeSelect(["retro", "poster"]);
  enhance(select);
  const trigger = triggerOf(select);
  trigger.getBoundingClientRect = () => ({
    top: 100, bottom: 132, left: 50, right: 182,
    width: 132, height: 32, x: 50, y: 100,
  });

  trigger.click();

  assert.equal(popup().style.width, "132px");
  cleanup();
});

test("selected options use highlight without a redundant checkmark", () => {
  const select = makeSelect(["low", "high"]);
  select.value = "high";
  enhance(select);
  triggerOf(select).click();

  const selected = popup().querySelector('[data-value="high"]');
  assert.equal(selected.getAttribute("aria-selected"), "true");
  assert.equal(selected.querySelector(".select-picker-check"), null);
  cleanup();
});

test("selects an option and closes", () => {
  const select = makeSelect();
  enhance(select, {});
  const trigger = triggerOf(select);
  trigger.click();
  const p = popup();
  const option = p.querySelector('[data-testid="select-picker-option"][data-value="high"]');
  assert.ok(option, "high option exists");
  option.click();
  assert.equal(select.value, "high", "select.value should update");
  assert.equal(p.hidden, true, "popup should close");
  const selected = select.options[select.selectedIndex];
  assert.equal(trigger.textContent.trim(), selected.textContent.trim());
  cleanup();
});

test("Tab closes the picker", () => {
  const select = makeSelect();
  enhance(select, {});
  triggerOf(select).click();
  const p = popup();
  assert.equal(p.hidden, false);
  p.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  assert.equal(p.hidden, true, "Tab should close popup");
  cleanup();
});

test("Escape closes the picker", () => {
  const select = makeSelect();
  enhance(select, {});
  triggerOf(select).click();
  const p = popup();
  assert.equal(p.hidden, false);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(p.hidden, true, "Escape should close popup");
  cleanup();
});

test("syncs after programmatic value change (auto)", () => {
  const select = makeSelect();
  enhance(select, {});
  const trigger = triggerOf(select);
  select.value = "low";
  const lowOpt = select.options[Array.from(select.options).findIndex((o) => o.value === "low")];
  assert.equal(trigger.textContent.trim(), lowOpt.textContent.trim());
  select.value = "";
  const emptyOpt = select.options[Array.from(select.options).findIndex((o) => o.value === "")];
  assert.equal(trigger.textContent.trim(), emptyOpt.textContent.trim());
  cleanup();
});

test("syncs after programmatic value change with change event", () => {
  const select = makeSelect();
  enhance(select, {});
  const trigger = triggerOf(select);
  select.value = "low";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  const lowOpt = select.options[Array.from(select.options).findIndex((o) => o.value === "low")];
  assert.equal(trigger.textContent.trim(), lowOpt.textContent.trim());
  select.value = "";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  const emptyOpt = select.options[Array.from(select.options).findIndex((o) => o.value === "")];
  assert.equal(trigger.textContent.trim(), emptyOpt.textContent.trim());
  cleanup();
});

test("syncs after programmatic value change via syncSelect", () => {
  const select = makeSelect();
  enhance(select, {});
  const trigger = triggerOf(select);
  select.value = "high";
  syncSelect(select);
  const highOpt = select.options[Array.from(select.options).findIndex((o) => o.value === "high")];
  assert.equal(trigger.textContent.trim(), highOpt.textContent.trim());
  cleanup();
});

test("search filters options", () => {
  const select = makeSelect();
  enhance(select, { searchable: true });
  triggerOf(select).click();
  const p = popup();
  const search = p.querySelector(".select-picker-search");
  assert.ok(search, "search input exists");
  search.value = "med";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  const opts = p.querySelectorAll('[data-testid="select-picker-option"]');
  assert.equal(opts.length, 1, "only matching option remains");
  assert.equal(opts[0].dataset.value, "medium", "matched option is medium");
  cleanup();
});

test("keyboard navigation moves focus", () => {
  const select = makeSelect();
  enhance(select, {});
  triggerOf(select).click();
  const p = popup();
  const opts = [...p.querySelectorAll('[data-testid="select-picker-option"]')];
  assert.equal(document.activeElement, opts[0], "first option focused");
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, opts[1], "ArrowDown moves to next");
  opts[2].focus();
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, opts[0], "Home moves to first");
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, opts[opts.length - 1], "End moves to last");
  cleanup();
});

test("Space activates the focused option instead of moving focus", () => {
  const select = makeSelect();
  enhance(select, {});
  triggerOf(select).click();
  const p = popup();
  const opts = [...p.querySelectorAll('[data-testid="select-picker-option"]')];
  opts[1].focus();
  const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
  opts[1].dispatchEvent(space);
  assert.equal(space.defaultPrevented, false, "Space is left to the button");
  assert.equal(document.activeElement, opts[1], "Space does not move focus");
  opts[1].click();
  assert.equal(select.value, opts[1].dataset.value, "focused option is chosen");
  assert.equal(p.hidden, true, "popup closes after choosing");
  cleanup();
});

test("destroy removes controller and restores select", () => {
  const select = makeSelect();
  const controller = enhanceSelect(select, {});
  assert.equal(select.dataset.selectPickerReady, "1", "ready flag set");
  controller.destroy();
  assert.equal(select.dataset.selectPickerReady, undefined, "ready flag cleared");
  assert.equal(document.querySelector('[data-testid="select-picker-popup"]'), null, "popup removed");
  select.value = "high";
  assert.equal(select.value, "high", "value assignment works after destroy");
  const c2 = enhanceSelect(select, {});
  assert.ok(c2, "re-enhance works");
  controllers.push(c2);
  cleanup();
});

test("computePickerPosition flips above when space below is tight", () => {
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 500, rectBottom: 520, rectWidth: 100,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [20, 20, 20], chromeHeight: 10,
    visibleOptionLimit: 0, minWidth: 180,
  });
  assert.equal(r.openAbove, true);
  assert.ok(r.maxHeight > 0);
  assert.ok(r.width >= 180);
});

test("computePickerPosition does not flip when space below meets threshold", () => {
  // spaceBelow (250) >= MENU_FLIP_THRESHOLD (220): threshold gate prevents flip
  // even though limitedHeight is huge and spaceAbove is larger.
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 300, rectBottom: 338, rectWidth: 100,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [100, 100, 100], chromeHeight: 0,
    visibleOptionLimit: 0, minWidth: 180,
  });
  assert.equal(r.openAbove, false);
});

test("computePickerPosition clamps width to viewport", () => {
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 10, rectBottom: 30, rectWidth: 1000,
    viewportWidth: 300, viewportHeight: 600,
    itemHeights: [20], chromeHeight: 0,
    visibleOptionLimit: 0, minWidth: 180,
  });
  assert.equal(r.width, 300 - 8 * 2, "width clamped to viewport minus margins");
});

test("computePickerPosition applies minWidth floor", () => {
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 10, rectBottom: 30, rectWidth: 50,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [20], chromeHeight: 0,
    visibleOptionLimit: 0, minWidth: 180,
  });
  assert.equal(r.width, 180, "width raised to minWidth");
});

test("computePickerPosition keeps popup the same width as its trigger by default", () => {
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 10, rectBottom: 30, rectWidth: 132,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [20], chromeHeight: 0,
  });
  assert.equal(r.width, 132);
});

test("computePickerPosition caps maxHeight by available space", () => {
  // available = max(96, spaceBelow=50) = 96, so maxHeight = 96
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 10, rectBottom: 542, rectWidth: 100,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [100, 100, 100], chromeHeight: 10,
    visibleOptionLimit: 0, minWidth: 180,
  });
  assert.equal(r.maxHeight, 96, "maxHeight capped by available space floor");
  assert.equal(r.openAbove, false);
});

test("computePickerPosition caps maxHeight by menuMaxHeight", () => {
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 10, rectBottom: 30, rectWidth: 100,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [20, 20, 20], chromeHeight: 10,
    visibleOptionLimit: 0, minWidth: 180, menuMaxHeight: 40,
  });
  assert.equal(r.maxHeight, 40, "maxHeight capped by menuMaxHeight");
});

test("computePickerPosition applies visibleOptionLimit", () => {
  // 5 items of 20px, limit 2 => limitedHeight = chromeHeight(10) + 20*2 = 50
  const r = computePickerPosition({
    rectLeft: 10, rectTop: 10, rectBottom: 30, rectWidth: 100,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [20, 20, 20, 20, 20], chromeHeight: 10,
    visibleOptionLimit: 2, minWidth: 180,
  });
  assert.equal(r.maxHeight, 50, "limitedHeight uses visibleOptionLimit");
});

test("computePickerPosition clamps left to viewport", () => {
  const r = computePickerPosition({
    rectLeft: 900, rectTop: 10, rectBottom: 30, rectWidth: 100,
    viewportWidth: 1000, viewportHeight: 600,
    itemHeights: [20], chromeHeight: 0,
    visibleOptionLimit: 0, minWidth: 180,
  });
  // width = min(max(100,180), 984) = 180; left = max(8, min(900, 1000-180-8=812)) = 812
  assert.equal(r.left, 812, "left clamped to keep popup in viewport");
});

test("type-ahead single char jumps to matching option", () => {
  const select = makeSelect();
  enhance(select, {});
  triggerOf(select).click();
  const p = popup();
  const opts = [...p.querySelectorAll('[data-testid="select-picker-option"]')];
  opts[0].focus();
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true, cancelable: true }));
  const mediumOpt = opts.find((o) => o.dataset.value === "medium");
  assert.equal(document.activeElement, mediumOpt, "focus moves to medium");
  cleanup();
});

test("type-ahead accumulates chars within timeout", () => {
  const select = makeSelect();
  enhance(select, {});
  triggerOf(select).click();
  const p = popup();
  const opts = [...p.querySelectorAll('[data-testid="select-picker-option"]')];
  opts[0].focus();
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true, cancelable: true }));
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true }));
  const lowOpt = opts.find((o) => o.dataset.value === "low");
  assert.equal(document.activeElement, lowOpt, "focus moves to low after 'lo'");
  cleanup();
});

test("type-ahead resets on close and reopen", () => {
  const select = makeSelect();
  enhance(select, {});
  triggerOf(select).click();
  const p = popup();
  const opts = [...p.querySelectorAll('[data-testid="select-picker-option"]')];
  opts[0].focus();
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true, cancelable: true }));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  triggerOf(select).click();
  const p2 = popup();
  const opts2 = [...p2.querySelectorAll('[data-testid="select-picker-option"]')];
  opts2[0].focus();
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true, cancelable: true }));
  const mediumOpt = opts2.find((o) => o.dataset.value === "medium");
  assert.equal(document.activeElement, mediumOpt, "buffer reset, 'm' jumps to medium");
  cleanup();
});

test("type-ahead does not interfere with search mode", () => {
  const select = makeSelect();
  enhance(select, { searchable: true });
  triggerOf(select).click();
  const p = popup();
  const search = p.querySelector(".select-picker-search");
  assert.ok(search, "search input exists");
  search.focus();
  assert.equal(document.activeElement, search, "search holds focus");
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, search, "type-ahead does not steal focus");
  search.value = "med";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  const opts = p.querySelectorAll('[data-testid="select-picker-option"]');
  assert.equal(opts.length, 1, "search filtered to one option");
  assert.equal(opts[0].dataset.value, "medium", "matched option is medium");
  cleanup();
});

test("limitToInitialOptions renders initial options", () => {
  const select = makeSelect(["a", "b", "c"]);
  const controller = enhance(select, { limitToInitialOptions: true });
  triggerOf(select).click();
  const p = popup();
  assert.equal(p.hidden, false, "popup opens");
  const opts = p.querySelectorAll('[data-testid="select-picker-option"]');
  assert.equal(opts.length, 3, "all initial options rendered");
  assert.doesNotThrow(() => controller.sync());
  cleanup();
});