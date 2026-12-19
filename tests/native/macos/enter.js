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
let notify,
  serial = 0;
const callbacks = new Map();
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    if (cmd === "plugin:event|listen" && args.event === "workspace-changed") {
      notify = () =>
        callbacks.get(args.handler)({
          event: args.event,
          id: 1,
          payload: null,
        });
    }
    if (cmd === "plugin:event|listen" && args.event === "show-about")
      window.openAbout = () =>
        callbacks.get(args.handler)({ event: args.event, payload: null });
    if (cmd === "build_info")
      return {
        version: "test",
        build: null,
        platform: "macos",
        arch: "aarch64",
      };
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
  transformCallback: (fn) => {
    const id = ++serial;
    callbacks.set(id, fn);
    return id;
  },
  unregisterCallback: (id) => callbacks.delete(id),
};

async function exerciseInput(title) {
  const send = (key) => window.webkit.messageHandlers.press.postMessage(key);
  if (mode === "ime-collapse") {
    target = title;
    title.focus();
    send("x");
    const notes = await find(".composer textarea");
    notes.focus();
    notes.addEventListener(
      "compositionstart",
      (e) => (trace.marked = e.isTrusted),
    );
    window.webkit.messageHandlers.mark.postMessage("start");
    await waitFor(() => notes.value === "候選");
    const header = (await find("h1")).getBoundingClientRect();
    window.webkit.messageHandlers.mouse.postMessage([
      header.x + 5,
      header.y + 5,
    ]);
    await waitFor(() => !notes.isConnected);
    title.focus();
    await find(".composer textarea");
    send("enter");
    await find(".task-content");
    return;
  }
  (await find(".task-content")).click();
  const summary = await waitFor(() =>
    Array.from(document.querySelectorAll("summary")).find((el) =>
      el.textContent.includes("重复任务"),
    ),
  );
  summary.click();
  const panel = summary.closest("details");
  const partial = mode === "until-partial";
  target = partial
    ? panel.querySelectorAll("input[type=date]")[1]
    : panel.querySelector("input[type=number]");
  target.focus();
  if (!partial) target.select();
  for (const key of partial ? ["\x7f"] : mode.split("-")[1]) {
    const count = trace.keys.length;
    send(key);
    await waitFor(() => trace.keys.length > count);
  }
  const button = Array.from(panel.querySelectorAll("button")).find(
    (el) => el.textContent === "保存重复规则",
  );
  await waitFor(() => button.disabled === (mode !== "interval-1e02"));
  trace.value = target.value;
  trace.partial = target.validity.badInput;
  button.click();
  if (!button.disabled || mode === "interval-1e02")
    await waitFor(
      () =>
        panel.textContent.includes("本机已保存") ||
        document
          .querySelector("dialog [role=status]")
          ?.textContent.includes("本机已保存"),
    );
  else await sleep(150);
}

async function exerciseSpace() {
  const generate = mode.startsWith("generate");
  const merge = mode.endsWith("merge");
  (await find(".task-content")).click();
  const summary = await waitFor(() =>
    Array.from(document.querySelectorAll("summary")).find((el) =>
      el.textContent.includes(generate ? "重复任务" : "任务步骤"),
    ),
  );
  summary.click();
  const details = summary.closest("details");
  if (generate) {
    const date = details.querySelectorAll("input[type=date]");
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(date[date.length - 1], "2026-12-15");
    date[date.length - 1].dispatchEvent(new Event("input", { bubbles: true }));
  }
  target = generate
    ? Array.from(details.querySelectorAll("button")).find(
        (el) => el.textContent === "生成实例",
      )
    : details.querySelector("input[type=checkbox]");
  const value = () =>
    generate ? details.querySelector("select").value : target.checked;
  await waitFor(() => target && !target.disabled);
  for (const type of ["keyup", "click"]) {
    window.addEventListener(
      type,
      (e) => {
        trace.keys.push([
          type,
          e.target === target,
          e.target.type,
          e.isTrusted,
        ]);
      },
      true,
    );
  }
  target.focus();
  trace.initial = value();
  window.webkit.messageHandlers.space.postMessage("down");
  await waitFor(() => trace.keys.length);
  if (merge) {
    await window.__TAURI_INTERNALS__.invoke("dispatch", {
      op: "test_merge_peer",
      input: {},
    });
    notify();
    await waitFor(() => value() === (generate ? "daily" : true));
  }
  trace.beforeRelease = value();
  window.webkit.messageHandlers.space.postMessage("up");
  await waitFor(() => trace.keys.some(([type]) => type === "click"));
  await waitFor(() =>
    document
      .querySelector(".extras [role=status]")
      ?.textContent.includes(merge ? "未执行" : "本机已保存"),
  );
}

async function exerciseRevoke() {
  (await find('[data-nav="ai"]')).click();
  (await find("details.client summary")).click();
  target = await find("details.client .danger");
  target.focus();
  trace.repeats = [];
  window.addEventListener("keydown", (e) => trace.repeats.push(e.repeat), true);
  const press = (phase) =>
    window.webkit.messageHandlers.press.postMessage(phase);
  press("down");
  await waitFor(() => target.textContent.includes("确认"));
  if (mode === "revoke-twice") press("up");
  if (mode !== "revoke-once") press(mode === "revoke-held" ? "repeat" : "down");
  press("up");
  await waitFor(() => trace.keys.length === (mode === "revoke-once" ? 1 : 2));
  if (mode === "revoke-twice") await waitFor(() => !target.isConnected);
  // Allow WebKit to finish the default action before closing the host.
  await sleep(200);
}

async function exerciseAbout(title) {
  function fill(input, value) {
    input.focus();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  await find('.tasks[aria-busy="false"]');
  fill(title, "Draft");
  (await find('.composer button[aria-label="标签"]')).click();
  (
    await waitFor(() =>
      Array.from(document.querySelectorAll(".composer button")).find(
        (b) => b.textContent === "新增标签",
      ),
    )
  ).click();
  const field = await find('.composer input[aria-label="新增标签"]');
  fill(field, "Unconfirmed");
  await waitFor(() => document.activeElement === field);
  window.openAbout();
  target = await find("dialog.about .dialog-title button");
  await waitFor(() => document.activeElement === target);
  if (mode === "about-escape")
    window.webkit.messageHandlers.escape.postMessage("press");
  else {
    window.addEventListener(
      "pointerdown",
      (e) => (trace.trustedClick = e.isTrusted && target.contains(e.target)),
      { capture: true, once: true },
    );
    const rect = target.getBoundingClientRect();
    window.webkit.messageHandlers.mouse.postMessage([
      rect.x + rect.width / 2,
      rect.y + rect.height / 2,
    ]);
  }
  await waitFor(() => !target.isConnected);
  await waitFor(() => document.activeElement === field);
  trace.draft = [title.value, field.value];
}

(async () => {
  try {
    const title = await find("#quick-title");
    if (/^(interval|until|ime)-/.test(mode)) {
      await exerciseInput(title);
      return;
    }
    if (mode.startsWith("revoke-")) {
      await exerciseRevoke();
      return;
    }
    if (mode.startsWith("about-")) {
      await exerciseAbout(title);
      return;
    }
    if (mode.includes("-")) {
      await exerciseSpace();
      return;
    }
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
  } finally {
    window.webkit.messageHandlers.done.postMessage(trace);
  }
})();
