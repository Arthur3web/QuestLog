import assert from "node:assert/strict";
import { test } from "node:test";
import { enhanceSelect } from "../../static/js/ui/select-picker.js";

const controllers = [];

function makeSelect(values = ["", "low", "medium", "high"]) {
  const select = document.createElement("select");
  select.id = "test-select";
  select.setAttribute("aria-label", "priority");
  values.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = `label-${v || "empty"}`;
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

test("opens and shows options", () => {
  const select = makeSelect();
  enhance(select, {});
  const trigger = triggerOf(select);
  trigger.click();
  const p = popup();
  assert.equal(p.hidden, false, "popup should open");
  const opts = p.querySelectorAll('[data-testid="select-picker-option"]');
  assert.ok(opts.length >= 4, "should render options");
  const values = [...opts].map((o) => o.dataset.value);
  assert.deepEqual(values, ["", "low", "medium", "high"]);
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
  const trigger = triggerOf(select);
  trigger.click();
  const p = popup();
  assert.equal(p.hidden, false);
  const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  p.dispatchEvent(ev);
  assert.equal(p.hidden, true, "Tab should close popup");
  cleanup();
});

test("Escape closes the picker", () => {
  const select = makeSelect();
  enhance(select, {});
  const trigger = triggerOf(select);
  trigger.click();
  const p = popup();
  assert.equal(p.hidden, false);
  const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.dispatchEvent(ev);
  assert.equal(p.hidden, true, "Escape should close popup");
  cleanup();
});

test("syncs after programmatic value change", () => {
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