import assert from "node:assert/strict";
import test from "node:test";
import { bindCardPointerEvents } from "./cardPointerEvents.js";

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const root = new EventTarget();
  const document = new EventTarget();
  root.ownerDocument = document;
  const track = { scrollLeft: 0 };
  const card = {
    closest: (selector) => (selector.includes(".home-track") ? track : card),
    setPointerCapture() {}
  };
  const actions = [];
  let pending;
  const controller = bindCardPointerEvents(root, {
    selector: ".poster",
    holdMs: 650,
    startHold: (node) => {
      pending = setTimeout(() => actions.push(["menu", node]), 650);
      return true;
    },
    cancelHold: () => clearTimeout(pending),
    openMenu: (node) => actions.push(["menu", node])
  });
  root.addEventListener("click", () => actions.push(["detail", card]));
  const send = (type, options, target = root) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, {
      detail: 1,
      isPrimary: true,
      button: 0,
      pointerId: 1,
      pointerType: "touch",
      clientX: 250,
      clientY: 100,
      ...options
    });
    Object.defineProperty(event, "timeStamp", { value: Date.now() });
    root.closest = () => card;
    if (!document.dispatchEvent(event)) return false;
    return target === document || target.dispatchEvent(event);
  };
  return { actions, card, controller, send, track, document };
}

test("a tap opens details once and a long touch opens only the menu", (t) => {
  const { send, card, actions } = setup(t);
  send("pointerdown");
  t.mock.timers.tick(65);
  send("pointerup");
  send("click");
  send("pointerdown");
  t.mock.timers.tick(500);
  assert.equal(send("contextmenu"), false);
  t.mock.timers.tick(160);
  send("pointerup");
  send("click");
  assert.deepEqual(actions, [
    ["detail", card],
    ["menu", card]
  ]);
});

test("releasing a long touch above a new dialog button cannot select it", (t) => {
  const { send, document } = setup(t);
  send("pointerdown");
  t.mock.timers.tick(900);
  send("pointerup");
  assert.equal(send("click", {}, document), false);
  send("pointerdown");
  t.mock.timers.tick(900);
  send("pointerup");
  send("pointerdown", {}, document);
  assert.equal(send("click", {}, document), true);
});

test("swiping, losing pointer capture, and leaving the page cancel poster holds", (t) => {
  const { send, actions, controller } = setup(t);
  for (const type of ["pointercancel", "lostpointercapture"]) {
    send("pointerdown");
    send(type);
    t.mock.timers.tick(700);
  }
  send("pointerdown");
  send("pointermove", { clientY: 45 });
  t.mock.timers.tick(700);
  send("pointerup");
  send("click");
  send("pointerdown");
  controller.abort();
  t.mock.timers.tick(700);
  assert.deepEqual(actions, []);
});

test("dragging scrolls the row without activating the poster and right click opens options", (t) => {
  const { send, track, card, actions } = setup(t);
  send("pointerdown", { pointerType: "mouse" });
  send("pointermove", { pointerType: "mouse", clientX: 85 });
  t.mock.timers.tick(700);
  send("pointerup");
  send("click");
  assert.equal(track.scrollLeft, 165);
  send("pointerdown", { button: 2, pointerType: "mouse" });
  assert.equal(send("contextmenu", { button: 2, pointerType: "mouse" }), false);
  assert.deepEqual(actions, [["menu", card]]);
});

test("search results and profiles open the touched card's menu without activating it", async (t) => {
  const originalHTMLElement = globalThis.HTMLElement;
  const originalStorage = globalThis.localStorage;
  globalThis.HTMLElement = class extends EventTarget {};
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  const { SearchScreen } = await import("../screens/search/searchScreen.js");
  const { ProfileSelectionScreen, Router } =
    await import("../../core/profile/profileSelectionScreen.js");
  const originalRoute = Router.getCurrent;
  Router.getCurrent = () => "profileSelection";
  t.after(() => {
    Router.getCurrent = originalRoute;
    globalThis.HTMLElement = originalHTMLElement;
    globalThis.localStorage = originalStorage;
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const profile of [false, true]) {
    const card = new HTMLElement();
    const document = new EventTarget();
    document.documentElement = { classList: { contains: (name) => name === "browser-input" } };
    Object.assign(card, {
      ownerDocument: document,
      dataset: profile ? { profileId: "2" } : { action: "openDetail", itemId: "tt2" },
      isConnected: true,
      classList: { contains: (name) => !profile && name === "search-result-card" },
      querySelector: () => null,
      querySelectorAll: (selector) =>
        selector === (profile ? ".profile-card" : "[data-action]") ? [card] : [],
      closest: (selector) =>
        selector.includes(profile ? ".profile-card" : ".search-result-card") ? card : null,
      matches: (selector) => profile && selector.includes(".profile-card"),
      setPointerCapture() {}
    });
    const actions = [];
    const screen = Object.assign(Object.create(profile ? ProfileSelectionScreen : SearchScreen), {
      container: card,
      getProfileById: (id) => ({ id }),
      openOptionsDialog: (target, pointer) => actions.push([target.id, pointer]),
      openPosterOptionsMenu: (target, pointer) => actions.push([target.dataset.itemId, pointer]),
      activateFocusedNode: () => actions.push("activate"),
      activateActionNode: () => actions.push("activate")
    });
    if (profile) screen.bindEvents();
    else screen.bindActionEvents();
    for (const delay of [800, 60]) {
      for (const type of ["pointerdown", "pointerup", "click"]) {
        const event = Object.assign(new Event(type, { cancelable: true }), {
          pointerType: "touch",
          pointerId: 1,
          button: 0,
          detail: 1,
          isPrimary: true
        });
        Object.defineProperty(event, "timeStamp", { value: Date.now() });
        if (document.dispatchEvent(event)) card.dispatchEvent(event);
        if (type === "pointerdown") t.mock.timers.tick(delay);
      }
    }
    assert.deepEqual(actions, [[profile ? "2" : "tt2", true], "activate"]);
    (screen.profilePointers || screen.posterPointers).abort();
  }
});
