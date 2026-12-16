import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { load } from "cheerio";

globalThis.__NUVIO_ENV__ = {
  NUVIO_SUPABASE_URL: "https://api.example.test",
  NUVIO_SUPABASE_ANON_KEY: "fixture"
};

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key)
};

const { AuthQrSignInScreen, AuthManager, I18n, Platform, Router, ServerConfigurationStore } =
  await import("./authQrSignInScreen.js");
const { createSettingsScreenMethods04 } =
  await import("../settings/settingsScreenMethods-04-render-collapsible-row.js");

const account = {
  style: {},
  addEventListener() {},
  querySelectorAll: () => [],
  querySelector(selector) {
    return selector === "#auth-email-form" ? this.form : null;
  },
  set innerHTML(markup) {
    this.$ = load(markup);
    this.form = null;
    if (!this.$("#auth-email-form").length) return;
    this.form = new EventTarget();
    this.form.elements = {};
    this.$("#auth-email-form input").each((_, input) => {
      this.form.elements[input.attribs.name] = { value: input.attribs.value || "" };
    });
  }
};
globalThis.HTMLElement = EventTarget;
globalThis.document = { getElementById: () => account };
Router.stack = [];

let screen;
beforeEach((t) => {
  storage.clear();
  ServerConfigurationStore.clearCache();
  Platform.current = { name: "browser" };
  globalThis.__NUVIO_ENV__.BROWSER_SERVER = true;
  t.mock.method(I18n, "t", (key) => key);
  screen = {
    ...AuthQrSignInScreen,
    startQr: t.mock.fn(async () => {}),
    loadConnectedStats: async () => {}
  };
});

test("the browser server offers email first and keeps QR and guest sign-in available", async () => {
  const settings = {
    ...createSettingsScreenMethods04(),
    actionMap: new Map(),
    renderSectionHeader: () => "",
    registerAction: () => ""
  };
  const $ = load(settings.renderAccountSection({ authState: "signedOut" }));
  assert.equal($(".settings-account-button-title").text(), "server_options_login_with_email");
  await screen.mount({ onboardingMode: true });
  assert.ok(account.form);
  assert.equal(account.$(".qr-title").text(), "server_options_login_with_email");
  assert.equal(account.$(".qr-description").text(), "account_sync_description");
  assert.equal(account.$("#qr-back-btn").text().trim(), "auth.qr.continueWithoutAccount");
  assert.equal(screen.startQr.mock.callCount(), 0);
  screen.toggleServerMenu();
  assert.equal(account.$("[data-action='login-qr']").length, 1);
  screen.toggleLoginMode(false);
  assert.equal(account.$("#qr-container").length, 1);
  assert.equal(screen.startQr.mock.callCount(), 1);
  screen.toggleServerMenu();
  assert.equal(account.$("[data-action='login-email']").length, 1);
  screen.toggleLoginMode(true);
  assert.ok(account.form);
});

test("TVs and the static browser build retain QR-only official sign-in", async () => {
  for (const name of ["webos", "tizen", "browser"]) {
    Platform.current = { name };
    globalThis.__NUVIO_ENV__.BROWSER_SERVER = name !== "browser";
    ServerConfigurationStore.clearCache();
    await screen.mount();
    assert.equal(account.form, null);
    assert.equal(account.$("#qr-container").length, 1);
    screen.toggleServerMenu();
    assert.equal(account.$("[data-action='login-email']").length, 0);
  }
});

test("custom servers retain their advertised sign-in methods", async () => {
  for (const name of ["browser", "webos"]) {
    Platform.current = { name };
    for (const [emailPasswordAuth, tvLogin] of [
      [false, true],
      [true, false],
      [true, true]
    ]) {
      ServerConfigurationStore.saveCustom({
        backendUrl: "https://custom.example.test",
        publishableKey: "fixture",
        isCustom: true,
        capabilities: { emailPasswordAuth, tvLogin }
      });
      await screen.mount();
      assert.equal(Boolean(account.form), emailPasswordAuth);
      assert.equal(screen.supportsQrAuth, tvLogin);
      if (emailPasswordAuth) assert.equal(account.$(".qr-description").text(), "auth.email.hint");
    }
  }
});

test("the browser handles text editing and Enter in the password field while TV remotes submit directly", async (t) => {
  ServerConfigurationStore.saveCustom({
    backendUrl: "https://custom.example.test",
    publishableKey: "fixture",
    isCustom: true,
    capabilities: { emailPasswordAuth: true }
  });
  await screen.mount();
  const input = account.$("#auth-password-input");
  const target = { dataset: input.data(), matches: (selector) => input.is(selector) };
  const querySelector = account.querySelector.bind(account);
  t.mock.method(account, "querySelector", (selector) =>
    selector === ".focusable.focused" ? target : querySelector(selector)
  );
  const submit = t.mock.method(screen, "submitEmailLogin", async () => {});
  const preventDefault = t.mock.fn();
  for (const keyCode of [37, 39, 86, 13]) {
    await screen.onKeyDown({ keyCode, target, ctrlKey: keyCode === 86, preventDefault });
  }
  assert.equal(preventDefault.mock.callCount(), 0);
  assert.equal(submit.mock.callCount(), 0);
  Platform.current = { name: "tizen" };
  await screen.onKeyDown({ keyCode: 13, target, preventDefault });
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(preventDefault.mock.callCount(), 1);
});

test("browser form submission reads pasted and autofilled values and signs in only once", async (t) => {
  const signIn = t.mock.method(AuthManager, "signInWithEmail", async () => {});
  await screen.mount({ onboardingMode: true });
  assert.equal(account.$("#auth-email-submit").attr("type"), "submit");
  const form = account.form;
  form.elements.email.value = "viewer@example.test";
  form.dispatchEvent(new Event("input"));
  form.elements.password.value = " a & b ";
  const submit = new Event("submit", { cancelable: true });
  form.dispatchEvent(submit);
  assert.equal(submit.defaultPrevented, true);
  assert.equal(account.$("#auth-password-input").attr("value"), undefined);
  account.form.dispatchEvent(new Event("submit", { cancelable: true }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signIn.mock.callCount(), 1);
  assert.deepEqual(signIn.mock.calls[0].arguments, ["viewer@example.test", " a & b "]);
  assert.equal(account.form, null);
  assert.equal(account.$("#qr-back-btn").text().trim(), "auth.qr.continue");
  assert.equal(storage.get("hasSeenAuthQrOnFirstLaunch"), "true");
});
