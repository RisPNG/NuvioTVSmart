export function bindCardPointerEvents(root, { selector, holdMs, startHold, cancelHold, openMenu }) {
  const controller = new AbortController();
  const { signal } = controller;
  const document = root.ownerDocument;
  let press = null;
  let suppressClick = false;
  const cancelPress = () => {
    if (press?.holding) cancelHold();
    press = null;
  };

  document.addEventListener(
    "pointerdown",
    () => {
      suppressClick = false;
    },
    { capture: true, signal }
  );
  root.addEventListener(
    "pointerdown",
    (event) => {
      cancelPress();
      if (!event.isPrimary || event.button !== 0) return;
      const card = event.target.closest(selector);
      if (!card) return;
      const track =
        event.pointerType === "mouse" && card.closest(".home-track, .search-results-track");
      press = {
        card,
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        time: event.timeStamp,
        holding: startHold(card),
        track,
        scrollLeft: track?.scrollLeft
      };
      card.setPointerCapture(event.pointerId);
    },
    { signal }
  );
  root.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerId !== press?.id) return;
      const dx = event.clientX - press.x;
      if (!suppressClick && Math.hypot(dx, event.clientY - press.y) < 8) return;
      if (press.holding) {
        cancelHold();
        press.holding = false;
      }
      suppressClick = true;
      if (press.track) press.track.scrollLeft = press.scrollLeft - dx;
    },
    { signal, passive: true }
  );
  root.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== press?.id) return;
      if (press.holding && event.timeStamp - press.time >= holdMs) {
        suppressClick = true;
        press = null;
      } else {
        cancelPress();
      }
    },
    { signal }
  );
  root.addEventListener("pointercancel", cancelPress, { signal });
  root.addEventListener("lostpointercapture", cancelPress, { signal });
  root.addEventListener(
    "contextmenu",
    (event) => {
      const card = event.target.closest(selector);
      if (!card) return;
      if (press?.card === card || openMenu(card)) event.preventDefault();
    },
    { signal }
  );
  document.addEventListener(
    "click",
    (event) => {
      if (!suppressClick || !event.detail) return;
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    { capture: true, signal }
  );
  signal.addEventListener("abort", cancelPress);
  return controller;
}
