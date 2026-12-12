// Injected at document start. The harness supplies the case name.
const trace = { keys: [], submits: 0, errors: [] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(read) {
  for (let i = 0; i < 100; i++) {
    const value = read();
    if (value) return value;
    await sleep(50);
  }
  throw Error("Timed out waiting for " + read);
}
const find = (selector) => waitFor(() => document.querySelector(selector));
let target;
window.addEventListener("error", (e) => trace.errors.push(e.message));
window.addEventListener("unhandledrejection", (e) =>
  trace.errors.push(String(e.reason)),
);
window.addEventListener(
  "keydown",
  (e) =>
    trace.keys.push([e.key, e.target === target, e.target.type, e.isTrusted]),
  true,
);
window.addEventListener("submit", () => trace.submits++, true);

localStorage.setItem(
  "listcove.preferences",
  JSON.stringify({
    lang: "zh-CN",
    week: 1,
    appearance: "system",
    dates: "localized",
  }),
);
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    if (cmd.startsWith("plugin:event")) return 1;
    if (cmd !== "dispatch") throw Error(cmd);
    const response = await fetch("/form", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const result = await response.json();
    if (result.error) throw Error(result.error);
    return result.ok;
  },
  transformCallback: () => 1,
  unregisterCallback: () => {},
};

(async () => {
  try {
    const title = await find("#quick-title");
    title.focus();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(title, "WK-Enter-" + mode);
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await find(".composer .pick-trigger");
    target = title;
    if (mode === "important") {
      target = await find(".composer .editor-meta input[type=checkbox]");
    } else if (mode !== "title") {
      const label = mode === "radio" ? "所属清单" : "标签";
      (
        await find('.composer .pick-trigger[aria-label="' + label + '"]')
      ).click();
      const menu = ".composer .popover ";
      await waitFor(() =>
        document.activeElement.matches(menu + ".search-box input"),
      );
      target = await find(
        menu + (mode === "search" ? ".search-box input" : ".pick-option input"),
      );
    }
    target.focus();
    if (document.activeElement !== target)
      throw Error("Focus did not reach " + mode);
    window.webkit.messageHandlers.press.postMessage(mode);
    await waitFor(() => trace.keys.length);
    if (mode === "title")
      await waitFor(() => document.querySelector(".task-content"));
    // Let WebKit deliver any implicit form submission before observing the host.
    await sleep(300);
  } catch (error) {
    trace.errors.push(String(error));
  }
  window.webkit.messageHandlers.done.postMessage(trace);
})();
