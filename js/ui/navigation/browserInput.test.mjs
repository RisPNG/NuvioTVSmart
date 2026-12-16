import assert from "node:assert/strict";
import test from "node:test";
import { FocusEngine } from "./focusEngine.js";
import { Router } from "./routerState.js";

const listeners = new Map();
const frames = [];
const controls = [];

class Element {
  constructor({ disabled = false } = {}) {
    this.disabled = disabled;
    this.classList = new Set();
    this.classList.contains = this.classList.has;
    this.classList.remove = this.classList.delete;
  }
  closest(selector) {
    return selector === ".focusable" ? this : null;
  }
  matches(selector) {
    return this.disabled && selector.includes(":disabled");
  }
  hasAttribute() {
    return false;
  }
  getAttribute() {
    return null;
  }
  getClientRects() {
    return [this.getBoundingClientRect()];
  }
  getBoundingClientRect() {
    return { width: 60, height: 60 };
  }
  focus() {
    document.activeElement = this;
  }
  scrollIntoView() {}
}

globalThis.__NUVIO_PLATFORM__ = "browser";
globalThis.HTMLElement = Element;
globalThis.getComputedStyle = () => ({ visibility: "visible" });
globalThis.document = {
  documentElement: { classList: new Set() },
  addEventListener(type, handler) {
    listeners.set(type, handler);
  },
  contains: (node) => controls.includes(node),
  getElementById: () => null
};
globalThis.window = { addEventListener() {} };
globalThis.requestAnimationFrame = (callback) => frames.push(callback);
const screen = {
  container: Object.assign(new Element(), {
    contains: (node) => controls.includes(node),
    querySelector: (selector) =>
      selector === ".focusable.focused"
        ? controls.find((node) => node.classList.has("focused"))
        : null,
    querySelectorAll: (selector) =>
      selector === ".focused" ? controls.filter((node) => node.classList.has("focused")) : controls
  })
};
Router.getCurrentScreen = () => screen;
FocusEngine.init();

test.beforeEach(() => {
  controls.splice(
    0,
    controls.length,
    new Element(),
    new Element({ disabled: true }),
    new Element()
  );
  controls[0].classList.add("focused");
  controls[0].focus();
});

test("a swipe never moves focus and a tap activates its own card once", () => {
  const activated = [];
  screen.onPointerActivate = (target) => {
    activated.push(target);
    return true;
  };
  const event = {
    target: controls[2],
    pointerType: "touch",
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {}
  };
  listeners.get("pointermove")(event);
  assert.equal(frames.length, 0);
  assert.equal(document.activeElement, controls[0]);
  listeners.get("click")(event);
  assert.equal(document.activeElement, controls[2]);
  assert.deepEqual(activated, [controls[2]]);
  assert.equal(event.defaultPrevented, true);
});

test("Tab skips disabled controls, cancels stale hover and lets the mouse take over again", () => {
  screen.onPointerActivate = () => true;
  const hover = { target: controls[0], pointerType: "mouse" };
  listeners.get("pointermove")(hover);
  const tab = {
    key: "Tab",
    target: controls[0],
    preventDefault() {
      this.prevented = true;
    }
  };
  listeners.get("keydown")(tab);
  frames.shift()();
  assert.equal(tab.prevented, true);
  assert.equal(document.activeElement, controls[2]);
  listeners.get("keydown")({ ...tab, target: controls[2], shiftKey: true });
  assert.equal(document.activeElement, controls[0]);
  listeners.get("pointermove")({ ...hover, target: controls[2] });
  frames.shift()();
  assert.equal(document.activeElement, controls[2]);
});

test("typing, composition, shortcuts and native click handlers retain control", () => {
  const actions = [];
  screen.onKeyDown = (event) => actions.push(event.key);
  screen.onPointerActivate = () => false;
  const target = controls[0];
  target.matches = (selector) => selector.includes("textarea");
  for (const key of [" ", "/", "Backspace", "ArrowLeft", "ArrowRight"])
    listeners.get("keydown")({ key, target });
  listeners.get("keydown")({ key: "Enter", isComposing: true, target });
  listeners.get("keydown")({ key: "k", ctrlKey: true, target });
  const click = {
    target,
    preventDefault() {
      this.prevented = true;
    }
  };
  listeners.get("click")(click);
  assert.deepEqual(actions, []);
  assert.ok(!click.prevented);
});

test("the wheel scrolls a horizontal filter bar and releases the page at its end", () => {
  const track = {
    scrollWidth: 500,
    clientWidth: 200,
    scrollHeight: 48,
    clientHeight: 48,
    scrollLeft: 0
  };
  const event = {
    target: { closest: () => track },
    deltaY: 3,
    deltaMode: 1,
    preventDefault() {
      this.defaultPrevented = true;
    }
  };
  listeners.get("wheel")(event);
  assert.equal(track.scrollLeft, 48);
  assert.equal(event.defaultPrevented, true);
  track.scrollWidth = track.clientWidth;
  event.defaultPrevented = false;
  listeners.get("wheel")(event);
  assert.equal(event.defaultPrevented, false);
});
