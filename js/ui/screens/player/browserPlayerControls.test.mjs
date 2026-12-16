import assert from "node:assert/strict";
import test from "node:test";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { PlayerController } = await import("./playerScreenContext.js");
const { createPlayerScreenMethods28 } =
  await import("./playerScreenMethods-28-unbind-video-events.js");
const { createPlayerScreenMethods32 } = await import("./playerScreenMethods-32-update-ui-tick.js");
const { createPlayerScreenMethods33 } =
  await import("./playerScreenMethods-33-resolve-media-action.js");
const { createPlayerScreenMethods68 } = await import("./playerScreenMethods-68-load-subtitles.js");
const { createPlayerScreenMethods69 } =
  await import("./playerScreenMethods-69-sync-pointer-focus.js");
const { createPlayerScreenMethods70 } =
  await import("./playerScreenMethods-70-on-pointer-activate.js");
const { createPlayerScreenMethods71 } = await import("./playerScreenMethods-71-on-key-down.js");

function player() {
  const video = { volume: 0.7, muted: false, currentTime: 60 };
  PlayerController.video = video;
  globalThis.document = { activeElement: null };
  return {
    ...createPlayerScreenMethods28(),
    ...createPlayerScreenMethods32(),
    ...createPlayerScreenMethods33(),
    ...createPlayerScreenMethods68(),
    ...createPlayerScreenMethods69(),
    ...createPlayerScreenMethods70(),
    ...createPlayerScreenMethods71(),
    container: { querySelector: () => video },
    uiRefs: { browserTools: {} },
    controlsVisible: true,
    paused: false,
    getPlaybackCurrentSeconds: () => video.currentTime,
    getPlaybackDurationSeconds: () => 120,
    isExternalFrameMode: () => false,
    isStartupErrorVisible: () => false,
    isPostPlayVisible: () => false,
    isLivePlayback: () => false,
    isSeekBarAvailable: () => true,
    isSkipIntroButtonFocusable: () => false,
    isNextEpisodeCardFocusable: () => false,
    togglePause() {
      this.paused = !this.paused;
    },
    setControlsVisible(visible) {
      this.controlsVisible = visible;
    },
    seekPlaybackSeconds(seconds) {
      video.currentTime = seconds;
    },
    showAspectToast() {},
    schedulePauseOverlay() {},
    renderSeekOverlay() {},
    renderProgressPosition() {},
    suppressControlsForHiddenSeek() {},
    resetControlsAutoHide() {},
    clearControlsAutoHide() {}
  };
}

test("dragging previews the seek, commits once on release, and respects the party seek target", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const screen = player();
  const seek = t.mock.method(screen, "seekPlaybackSeconds");
  screen.partyUserSeekTarget = (ms) => Math.min(ms, 90000);
  const shell = {
    getBoundingClientRect: () => ({ left: 20, width: 120 }),
    setPointerCapture: t.mock.fn()
  };
  screen.uiRefs = { progressShell: shell };
  const move = (type, clientX, pointerId = 2) =>
    screen.seekProgressFromPointer({ pointerId, type, button: 0, clientX }, shell);
  move("pointerdown", 50);
  assert.deepEqual(shell.setPointerCapture.mock.calls[0].arguments, [2]);
  assert.equal(screen.seekPreviewSeconds, 30);
  move("pointermove", 200);
  assert.equal(screen.seekPreviewSeconds, 120);
  move("pointerup", 70, 3);
  assert.equal(seek.mock.callCount(), 0);
  move("pointerup", 135);
  move("lostpointercapture", 135);
  assert.equal(screen.getPlaybackCurrentSeconds(), 90);
  assert.equal(seek.mock.callCount(), 1);
  move("pointerdown", 95);
  move("pointercancel", 0);
  move("pointerup", 15);
  move("pointerdown", 40);
  screen.getPostPlayState = () => ({});
  screen.consumeBackRequest();
  move("pointermove", 75);
  move("pointerup", 95);
  t.mock.timers.tick(1000);
  assert.equal(screen.seekPreviewSeconds, null);
  assert.equal(seek.mock.callCount(), 1);
});

test("Tab reveals the controls for keyboard focus without opening them behind a dialog", () => {
  const screen = player();
  screen.controlsVisible = false;
  screen.audioDialogVisible = true;
  screen.onTabFocus();
  assert.equal(screen.controlsVisible, false);
  screen.audioDialogVisible = false;
  screen.onTabFocus();
  assert.equal(screen.controlsVisible, true);
  assert.equal(screen.paused, false);
});

test("a second click while opening a source cannot pause behind the loading screen", () => {
  const screen = player();
  screen.loadingVisible = true;
  screen.hasPresentedPlaybackFrame = false;
  screen.controlsVisible = false;
  screen.onPointerSurfaceActivate(PlayerController.video, { pointerType: "mouse" });
  screen.onPointerSurfaceActivate(PlayerController.video, { pointerType: "touch" });
  assert.equal(screen.paused, false);
  assert.equal(screen.controlsVisible, false);
});

test("a tap reveals or hides controls, mouse movement reveals them, and clicking pauses", () => {
  const screen = player();
  const video = PlayerController.video;
  screen.controlsVisible = false;
  screen.onPointerSurfaceActivate(video, { pointerType: "touch" });
  assert.equal(screen.controlsVisible, true);
  screen.onPointerSurfaceActivate(video, { pointerType: "touch" });
  assert.equal(screen.controlsVisible, false);
  screen.onPointerMove({ pointerType: "mouse" });
  assert.equal(screen.controlsVisible, true);
  assert.equal(screen.paused, false);
  screen.onPointerSurfaceActivate(video, { pointerType: "mouse" });
  assert.equal(screen.paused, true);
  screen.audioDialogVisible = true;
  screen.onPointerSurfaceActivate(video, { pointerType: "mouse" });
  assert.equal(screen.paused, true);
});

test("controls leave delegated clicks alone and the Back button exits in one click", (t) => {
  const screen = player();
  screen.navigateBackToStreamScreen = t.mock.fn();
  const party = { dataset: { partyAction: "invite" }, closest: () => null };
  assert.equal(screen.onPointerActivate(party, { type: "click" }), false);
  const back = {
    dataset: { playerTool: "back" },
    closest: (selector) => (selector === "[data-player-tool]" ? back : null)
  };
  assert.equal(screen.onPointerActivate(back, { type: "click" }), true);
  assert.equal(screen.navigateBackToStreamScreen.mock.callCount(), 1);
});

test("browser shortcuts operate on the player and leave editing, dialogs, and remote keys alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const screen = player();
  const press = (key, options) => screen.onKeyDown({ key, preventDefault() {}, ...options });
  await press(" ");
  await press(" ", { repeat: true });
  assert.equal(screen.paused, true);
  await press("k");
  assert.equal(screen.paused, false);
  await press("j");
  t.mock.timers.tick(1000);
  assert.equal(screen.getPlaybackCurrentSeconds(), 50);
  await press("l");
  t.mock.timers.tick(1000);
  assert.equal(screen.getPlaybackCurrentSeconds(), 60);
  await press("M");
  assert.equal(PlayerController.video.muted, true);
  await press("+");
  assert.equal(PlayerController.video.muted, false);
  assert.equal(PlayerController.video.volume, 0.75);
  await press("f", { ctrlKey: true });
  await press(" ", { target: { matches: () => true } });
  screen.speedDialogVisible = true;
  screen.handleSpeedDialogKey = () => true;
  await press("k");
  screen.speedDialogVisible = false;
  screen.uiRefs.browserTools = null;
  await press(" ");
  assert.equal(screen.paused, false);
});

test("fullscreen follows the actual document state after the browser exits independently", async () => {
  const screen = player();
  document.fullscreenEnabled = true;
  screen.container.requestFullscreen = async () => {
    document.fullscreenElement = screen.container;
  };
  document.exitFullscreen = async () => {
    document.fullscreenElement = null;
  };
  const press = () => screen.onKeyDown({ key: "f", preventDefault() {} });
  await press();
  assert.equal(document.fullscreenElement, screen.container);
  await document.exitFullscreen();
  await press();
  assert.equal(document.fullscreenElement, screen.container);
  await press();
  assert.equal(document.fullscreenElement, null);
});
