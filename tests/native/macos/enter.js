// Injected at document start. The harness supplies the case name.
const trace = { keys: [], submits: 0, errors: [] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(read) {
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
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
  expires,
  dragRead = 0,
  holdDrag = false,
  holdRow = false,
  replaceAtRead = false,
  serial = 0,
  dropSave = mode === "retry-name";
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
    if (cmd === "plugin:event|listen" && args.event === "invitation-changed")
      window.refreshInvite = () =>
        callbacks.get(args.handler)({
          event: args.event,
          id: 2,
          payload: null,
        });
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
    if (replaceAtRead && args.op === "sync_status") {
      args = { ...args, replace: true };
      replaceAtRead = false;
    }
    const response = await fetch("/form", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const result = await response.json();
    if (result.error) throw Error(result.error);
    if (
      mode.startsWith("drag-") &&
      args.op === "search_tasks" &&
      args.input.sort === "manual"
    )
      dragRead++;
    if (holdDrag && args.op === "search_tasks") {
      await waitFor(() => !holdDrag);
    }
    if (holdRow && args.op === "search_tasks") {
      holdRow = false;
      await waitFor(() => document.querySelector(".tasks")?.inert);
      trace.inert = true;
      await waitFor(
        () => document.hasFocus() && document.activeElement === document.body,
      );
      trace.blurred = true;
    }
    if (args.op === "sync_invite") expires = result.ok.expires_at * 1000;
    if (dropSave && args.op === "save_task") {
      dropSave = false;
      throw Error("Reply lost after commit");
    }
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

// Exercise the native pointer that arms the handle. Dispatch only the
// transfer phase locally, without starting a system-wide macOS drag.
async function exerciseDrag() {
  const stale = mode === "drag-reorder";
  const native = window.webkit.messageHandlers;
  (await find('[data-nav="list/' + context.list + '"]')).click();
  const order = () =>
    Array.from(
      document.querySelectorAll("[aria-busy=false].tasks .task-row strong"),
      (node) => node.textContent,
    ).join("");
  const handle = () => document.querySelector(".tasks [draggable=true]");
  await waitFor(() => dragRead && order() === "ABC" && handle());
  trace.down = [];
  trace.up = 0;
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (e.isTrusted && e.isPrimary && e.button === 0)
        trace.down.push(
          e.target.closest(".task-row")?.querySelector("strong").textContent,
        );
    },
    true,
  );
  document.addEventListener(
    "pointerup",
    (e) => {
      if (e.isTrusted) trace.up++;
    },
    true,
  );
  async function press() {
    const rect = handle().getBoundingClientRect();
    const position = [rect.x + rect.width / 2, rect.y + rect.height / 2];
    const count = trace.down.length;
    native.mouseDown.postMessage(position);
    await waitFor(() => trace.down.length === count + 1);
    return async () => {
      native.mouseUp.postMessage(position);
      await waitFor(() => trace.up === count + 1);
    };
  }
  let release = await press();
  await window.__TAURI_INTERNALS__.invoke("dispatch", {
    op: "test_merge_peer",
    input: {},
  });
  const previous = dragRead;
  const pending = mode === "drag-pending";
  holdDrag = pending;
  notify();
  const fresh = () =>
    dragRead > previous && order() === (stale ? "BAC" : "ABC");
  if (pending) {
    await waitFor(
      () =>
        dragRead > previous && document.querySelector(".tasks[aria-busy=true]"),
    );
    const root = document.querySelector(".tasks");
    trace.gripOnly =
      !handle().closest("[inert]") &&
      Array.from(root.querySelectorAll("button")).every((b) =>
        b.closest("[inert]"),
      );
  } else await waitFor(fresh);
  const transfer = async () => {
    const dataTransfer = new DataTransfer();
    const send = (node, type) =>
      node.dispatchEvent(
        new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }),
      );
    const from = handle();
    const started = send(from, "dragstart");
    if (holdDrag) {
      holdDrag = false;
      await waitFor(fresh);
    }
    if (!started) return false;
    const to = document.querySelector(".tasks .task-row:last-child");
    send(to, "dragover");
    send(to, "drop");
    send(from, "dragend");
    return true;
  };
  trace.accepted = [await transfer()];
  await release();
  if (stale) {
    await waitFor(() => document.body.textContent.includes("本次操作未执行"));
    release = await press();
    trace.accepted.push(await transfer());
    await release();
  }
  await waitFor(() => order() === (stale ? "ACB" : "BCA"));
}

async function exerciseDetail() {
  if (mode.startsWith("row-")) {
    const apply = mode === "row-unrelated" || mode === "row-unique";
    const matches = (name) =>
      document.querySelector(".task-meta span")?.textContent ===
      (mode === "row-qualified" ? name + " / Before" : "Before");
    if (context.parent) await waitFor(() => matches("Work"));
    target = await find(".tasks:not([inert]) .toggle-complete");
    await waitFor(() => document.hasFocus());
    target.focus();
    window.webkit.messageHandlers.space.postMessage("down");
    await waitFor(() => trace.keys.length);
    await window.__TAURI_INTERNALS__.invoke(
      "dispatch",
      context.parent
        ? { op: "rename_group", input: { id: context.parent, name: "Home" } }
        : apply
          ? { op: "update_task", input: { id: context.task, notes: "later" } }
          : { op: "rename_list", input: { id: context.list, name: "After" } },
    );
    holdRow = true;
    notify();
    await waitFor(
      () => trace.inert && document.querySelector(".tasks:not([inert])"),
    );
    if (context.parent) trace.pathChecked = matches("Home");
    window.addEventListener(
      "keyup",
      () => {
        trace.focusKept = document.activeElement === target;
      },
      { once: true },
    );
    window.webkit.messageHandlers.space.postMessage("up");
    await waitFor(() =>
      apply
        ? target.classList.contains("checked")
        : document.body.textContent.includes("本次操作未执行"),
    );
    return;
  }
  (await find(".task-content")).click();
  const dialog = await find("dialog");
  const button = (label) =>
    waitFor(() =>
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => (b.getAttribute("aria-label") || b.textContent) === label,
      ),
    );
  const native = window.webkit.messageHandlers;
  async function typeX(field) {
    target = await find(field);
    target.focus();
    native.press.postMessage("x");
    await waitFor(() => target.value === "x");
  }
  if (mode.startsWith("label-")) {
    const tag = mode === "label-tag";
    const trigger = await button(tag ? "标签" : "所属清单");
    const name = tag ? "WK-tag" : "收集箱";
    trigger.click();
    const label = await waitFor(() =>
      Array.from(dialog.querySelectorAll(".pick-option")).find(
        (el) => el.textContent.trim() === name,
      ),
    );
    label.scrollIntoView({ block: "center", behavior: "instant" });
    // Offscreen WebKit windows may suspend animation timelines. Check
    // the actual hit target and avoid clicking the input directly.
    const [x, y] = await waitFor(() => {
      const box = label.getBoundingClientRect();
      const point = [box.x + box.width / 2, box.y + box.height / 2];
      return document.elementFromPoint(...point) === label && point;
    });
    trace.hit = document.elementFromPoint(x, y)?.tagName;
    label.addEventListener("mousedown", (e) => (trace.down = e.isTrusted));
    label.querySelector("input").addEventListener("click", (e) => {
      trace.forwarded = e.isTrusted;
    });
    native.mouse.postMessage([x, y]);
    await waitFor(() => trace.forwarded || !label.isConnected);
    if (!trace.forwarded) return;
    await waitFor(() => trigger.innerText.trim() === name);
    if (label.isConnected) trigger.click();
    (await button("保存")).click();
    await waitFor(() => !dialog.isConnected);
    return;
  }
  if (mode === "retry-name") {
    await typeX("dialog textarea");
    (await button("保存")).click();
    const retry = await button("重试上次保存");
    const name = async () => {
      (await button("标签")).click();
      (await button("新增标签")).click();
      return await find('dialog input[aria-label="新增标签"]');
    };
    await name();
    await typeX('dialog input[aria-label="新增标签"]');
    (await button("标签")).click();
    await waitFor(() => !target.isConnected);
    retry.click();
    await waitFor(() => !retry.isConnected);
    const pending = await name();
    await waitFor(() => document.activeElement === pending);
    trace.focusKept = true;
    trace.pendingName = pending.value;
    return;
  }

  const list = await button("所属清单");
  const summary = await waitFor(() =>
    Array.from(dialog.querySelectorAll("summary")).find((s) =>
      s.textContent.includes("任务步骤"),
    ),
  );
  summary.click();
  const draft = mode === "draft-rename";
  const keep = mode === "decision-unrelated";
  const mouse = mode === "decision-mouse";
  const position = () => {
    const rect = target.getBoundingClientRect();
    return [rect.x + rect.width / 2, rect.y + rect.height / 2];
  };
  if (draft) {
    await typeX('dialog input[aria-label="步骤名称"]');
  } else {
    target = await button(keep || mouse ? "保留此版本" : "确认移除");
    target.focus();
    target.scrollIntoView({ block: "center" });
    trace.gesture = [];
    for (const type of ["mousedown", "mouseup", "keyup", "click"]) {
      target.addEventListener(type, (event) => {
        if (event.isTrusted) trace.gesture.push(type);
      });
    }
    if (mouse) native.mouseDown.postMessage(position());
    else native.space.postMessage("down");
    await waitFor(() => trace.keys.length || trace.gesture.length);
  }

  await window.__TAURI_INTERNALS__.invoke(
    "dispatch",
    keep
      ? { op: "update_task", input: { id: context.task, notes: "later" } }
      : { op: "rename_list", input: { id: context.list, name: "After" } },
  );
  notify();
  // The ordinary editor intentionally keeps its original notes. The
  // occurrence panel marks a new source version even while collapsed.
  if (keep) await waitFor(() => dialog.textContent.includes("任务内容已更新"));
  else await waitFor(() => list.textContent.includes("After"));
  trace.focusKept = mouse
    ? target.isConnected
    : document.activeElement === target;
  if (draft) {
    const add = await button("添加");
    trace.blocked = add.matches(":disabled") && target.value === "x";
    (await button("确认当前任务")).click();
    await waitFor(() => !add.matches(":disabled"));
    add.click();
  } else if (mouse) native.mouseUp.postMessage(position());
  else native.space.postMessage("up");
  await waitFor(() =>
    dialog.textContent.includes(
      draft || keep ? "本机已保存" : "本次操作未执行",
    ),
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
    if (mode.startsWith("drag-")) {
      await exerciseDrag();
      return;
    }
    if (mode.startsWith("invite-")) {
      await exerciseInvitation();
      return;
    }
    if (context.task) {
      await exerciseDetail();
      return;
    }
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
