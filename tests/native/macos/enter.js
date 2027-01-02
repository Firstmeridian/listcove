// Injected at document start. The harness supplies the case name.
// A failed assertion must remain diagnosable without recording unexpected
// characters, text contents, invitation values, paths or key codes.
const events = { counts: {}, first: [] };
const trace = { keys: [], submits: 0, errors: [], events };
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
function control(node) {
  if (!node) return "unset";
  if (node.matches?.("[draggable=true]")) return "handle";
  if (node.closest?.("[draggable=true]")) return "handle-child";
  if (node.matches?.("button,input,textarea,select")) return node.type;
  if (node.matches?.("label,body")) return node.localName;
  return "other";
}
for (const type of [
  "keydown",
  "keyup",
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
]) {
  window.addEventListener(
    type,
    (event) => {
      if (event.isTrusted) {
        const same = event.target === target;
        const count = (events.counts[type] ??= { total: 0, same: 0 });
        count.total++;
        if (same) count.same++;
        if (events.first.length < 24) {
          events.first.push([
            type,
            control(target),
            control(event.target),
            same,
          ]);
          // Keep the last bounded snapshot in case WebKit stops servicing
          // the script before its final postMessage.
          window.webkit.messageHandlers.progress.postMessage(events);
        }
      }
      if (type !== "keydown") return;
      // Keep only the scripted test alphabet for the existing assertions.
      // No key value is copied to the public receipt or console.
      const same = event.target === target;
      const key =
        same &&
        event.isTrusted &&
        [
          "Enter",
          "Escape",
          "Backspace",
          " ",
          "x",
          "1",
          "e",
          "0",
          "2",
          "3",
        ].includes(event.key)
          ? event.key
          : "unexpected";
      trace.keys.push([key, same, control(event.target), event.isTrusted]);
    },
    true,
  );
}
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
  dropSave = mode === "retry-name" || mode === "calendar-save";
let saveCalls = 0;
let inFlight = 0,
  dispatched = 0;
async function sendToHost(args, control) {
  dispatched++;
  inFlight++;
  try {
    const response = await fetch("/form", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...args, desktop: control !== true }),
    });
    return await response.json();
  } finally {
    inFlight--;
  }
}
const callbacks = new Map();
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args, control = false) => {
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
    if (args.op === "save_task") saveCalls++;
    if (replaceAtRead && args.op === "sync_status") {
      args = { ...args, replace: true };
      replaceAtRead = false;
    }
    const result = await sendToHost(args, control);
    if (result.error) throw { kind: "refused", message: result.error };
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
      if (mode === "calendar-save") {
        trace.committed = true;
        await waitFor(() => !document.querySelector("dialog[open]"));
      }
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

// Only explicit test setup and independent concurrent writes bypass the
// desktop bridge's first-execution prerequisites.
const intervene = (args) =>
  window.__TAURI_INTERNALS__.invoke("dispatch", args, true);

async function exerciseInput(title) {
  const send = (key) => window.webkit.messageHandlers.press.postMessage(key);
  if (mode === "ime-collapse") {
    target = title;
    title.focus();
    send("x");
    (await find('.composer [aria-controls="quick-options"]')).click();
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
    await intervene({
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
    target = handle();
    const rect = target.getBoundingClientRect();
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
  await intervene({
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
    await intervene(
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
    target = label;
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

  await intervene(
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

// A simultaneously renamed sentinel list proves that the new directory
// reached the rendered UI, even when the changed tag is no longer selected.
async function exerciseChoice() {
  const { kind, change, first, second, witness } = context;
  const native = window.webkit.messageHandlers;
  (await find(".task-content")).click();
  const dialog = await find("dialog");
  const action = (name) =>
    waitFor(() =>
      Array.from(dialog.querySelectorAll("button")).find(
        (item) =>
          (item.getAttribute("aria-label") || item.textContent.trim()) === name,
      ),
    );
  const trigger = await action(kind === "tag" ? "标签" : "所属清单");
  const choose = async (checked) => {
    trigger.click();
    const option = await waitFor(() =>
      Array.from(dialog.querySelectorAll(".pick-option"))
        .find((item) => item.textContent.trim() === "工作")
        ?.querySelector("input"),
    );
    if (option.checked !== checked) option.click();
    if (option.isConnected) trigger.click();
  };
  const removal = change === "remove";
  const retain = change === "retain";
  if (!retain) await choose(!removal);
  const observe = async (name) => {
    await waitFor(() => trigger.innerText.trim() === name);
    trace.labels.push(name);
  };
  trace.labels = [];
  await observe(removal ? "私人" : "工作");
  const note = dialog.querySelector("textarea");
  Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  ).set.call(note, "WK-note");
  note.dispatchEvent(new Event("input", { bubbles: true }));
  target = await action("保存");
  target.scrollIntoView({ block: "center", behavior: "instant" });
  const hit = () =>
    waitFor(() => {
      const rect = target.getBoundingClientRect();
      const point = [rect.x + rect.width / 2, rect.y + rect.height / 2];
      return document.elementFromPoint(...point) === target && point;
    });
  trace.gesture = [];
  for (const type of ["mousedown", "mouseup", "click"])
    target.addEventListener(type, (event) => {
      if (event.isTrusted && event.target === target) trace.gesture.push(type);
    });
  native.mouseDown.postMessage(await hit());
  await waitFor(() => trace.gesture.length === 1);

  async function rename(id, name, entity = kind) {
    await intervene({ op: "rename_" + entity, input: { id, name } });
  }
  async function refresh(mark, label) {
    await rename(witness, mark, "list");
    notify();
    await waitFor(() =>
      document
        .querySelector('[data-nav="list/' + witness + '"]')
        ?.textContent.includes(mark),
    );
    await observe(label);
  }
  if (change === "other") {
    await rename(second, "移交");
    await refresh("WK-one", "工作");
  } else {
    await rename(first, "私人");
    await rename(second, "工作");
    await refresh("WK-one", removal ? "工作" : "私人");
    if (change === "back") {
      await rename(second, "私人");
      await rename(first, "工作");
      await refresh("WK-two", "工作");
    }
  }
  // An inline warning can move the original button. Exercise the same
  // control after layout, not an accidental pointer release elsewhere.
  native.mouseUp.postMessage(await hit());
  await waitFor(() => trace.gesture.includes("mouseup"));
  await waitFor(
    () => !dialog.isConnected || dialog.innerText.includes("本次操作未执行"),
  );
  trace.cancelled =
    dialog.isConnected && dialog.innerText.includes("本次操作未执行");
  trace.firstSubmits = trace.submits;
  trace.firstCalls = saveCalls;
  if (!trace.cancelled) return;
  const current = await intervene({
    op: "get_task",
    input: { id: context.id },
  });
  trace.unchanged = current.version === context.version && current.notes === "";
  trace.noteKept = note.value === "WK-note";
  if (kind === "tag") {
    trace.changed = dialog.innerText.includes("标签已变化");
    (await action("撤回失效的标签更改")).click();
  }
  await choose(!removal);
  await observe(removal ? "私人" : "工作");
  native.mouse.postMessage(await hit());
  await waitFor(() => !dialog.isConnected);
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

// Start with a real parked edit or a verified selection. Only the first
// keydown may act on the original button. WebKit delivers the repeat to
// the control that took focus, without another physical key press.
async function exerciseHandoff() {
  const draft = mode === "held-draft";
  const edit = (name) =>
    [...document.querySelectorAll(".category-list .line")]
      .find((row) => row.textContent.includes(name))
      ?.querySelector('[aria-label="编辑分类"]');
  const rows = () => document.querySelectorAll(".chosen-tasks [data-member]");
  const button = (name) =>
    waitFor(() =>
      [...document.querySelectorAll("main button")].find(
        (b) => b.textContent === name && !b.disabled,
      ),
    );
  let keep;
  if (draft) {
    (await find('[data-nav="catalog"]')).click();
    (await waitFor(() => edit("WK-A"))).click();
    const input = await find('.category-list input[aria-label="新名称"]');
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(input, "WK-X");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    edit("WK-B").click();
    target = await waitFor(() => edit("WK-A"));
  } else {
    await find('.tasks[aria-busy="false"]');
    (await button("选择")).click();
    for (const label of "ABC") {
      const box = await find('[aria-label="选择任务 WK-' + label + '"]');
      box.click();
      await waitFor(() => box.checked && !box.disabled);
    }
    (await button("完成选择")).click();
    (await find(".chosen-tasks > summary")).click();
    await waitFor(() => rows().length === 3);
    keep = rows()[2].dataset.member;
    target = rows()[0].querySelector("button");
  }
  trace.repeats = [];
  window.addEventListener("keydown", (e) => trace.repeats.push(e.repeat), true);
  const press = (phase) =>
    window.webkit.messageHandlers.press.postMessage(phase);
  target.focus();
  press("down");
  // The other category still has a live input until the first activation.
  // Do not mistake that control for the one receiving the next key.
  await waitFor(() => trace.keys.length === 1 && !target.isConnected);
  target = await waitFor(() =>
    draft
      ? document.querySelector('.category-list input[aria-label="新名称"]')
      : rows().length === 2 && rows()[0].querySelector("button"),
  );
  await waitFor(() => document.activeElement === target);
  press("repeat");
  press("up");
  await waitFor(() => trace.keys.length === 2);
  await sleep(150);
  trace.held =
    document.activeElement === target &&
    (draft
      ? trace.submits === 0 && target.value === "WK-X"
      : rows().length === 2);
  if (!trace.held) return;
  press("once");
  await waitFor(() => (draft ? edit("WK-X") : rows().length === 1));
  trace.continued = draft
    ? document.activeElement === edit("WK-X")
    : rows()[0].dataset.member === keep;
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

async function calendarSave() {
  const native = window.webkit.messageHandlers;
  const button = (text) =>
    waitFor(() =>
      [...document.querySelectorAll("button")].find(
        (el) => el.textContent.trim() === text,
      ),
    );
  (await find('[data-nav="calendar"]')).click();
  (await button("添加任务")).click();
  target = await find("#detail-title");
  target.focus();
  native.press.postMessage("x");
  await waitFor(() => target.value === "x");
  native.press.postMessage("both");
  await waitFor(() => trace.committed);
  target = await find("dialog[open] .dialog-title button");
  target.focus();
  native.escape.postMessage("press");
  const result = await find(".save-inbox");
  await waitFor(() => result.textContent.includes("保存结果未确认"));
  result.click();
  target = await button("重试上次保存");
  target.focus();
  native.press.postMessage("both");
  await waitFor(() =>
    document.querySelector("dialog[open]")?.textContent.includes("本机已保存"),
  );
}

async function calendarToggle() {
  (await find('[data-nav="calendar"]')).click();
  (await find("#day-undated")).click();
  const selector = ".calendar-entry .toggle-complete";
  target = await find(selector);
  target.focus();
  const label = () => target.getAttribute("aria-label");
  trace.states = [label()];
  for (const [handler, done] of [
    ["space", true],
    ["press", false],
  ]) {
    window.webkit.messageHandlers[handler].postMessage("both");
    target = await find(selector + (done ? ".checked" : ":not(.checked)"));
    await waitFor(() => document.activeElement === target);
    trace.states.push(label());
  }
  trace.focusKept =
    document.querySelector("#day-undated").getAttribute("aria-pressed") ===
      "true" && !document.querySelector("dialog[open]");
}

async function fixedTargets(title) {
  const native = window.webkit.messageHandlers;
  const center = (el) => {
    const r = el.getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  };
  const frame = () =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  const id = (el) =>
    el
      .closest(".task-row")
      ?.querySelector(".task-content")
      .id.slice("task-entry-".length);
  trace.hits = [];
  const state = (el) =>
    el.closest(".filter-bar button") ? "filters" : id(el) || "other";
  for (const type of ["mousedown", "mouseup", "click"])
    window.addEventListener(
      type,
      (e) => {
        if (e.isTrusted) trace.hits.push([type, state(e.target)]);
      },
      true,
    );
  async function clickAt(point) {
    const n = trace.hits.length;
    native.mouseDown.postMessage(point);
    await waitFor(() => trace.hits.length > n);
    native.mouseUp.postMessage(point);
    await waitFor(() => trace.hits.length >= n + 2);
    await frame();
  }
  await find(".task-content");
  if (mode === "fixed-filter") {
    title.focus();
    await waitFor(() =>
      document.querySelector(".composer [aria-expanded=true]"),
    );
    const b = await find(".filter-bar button");
    await frame();
    trace.points = [center(b)];
    await clickAt(trace.points[0]);
    trace.expanded = b.getAttribute("aria-expanded") === "true";
    return;
  }
  (await find(".list-tools button")).click();
  await find(".task-row input");
  if (mode === "fixed-selection-expanded") {
    title.focus();
    await waitFor(() =>
      document.querySelector(".composer [aria-expanded=true]"),
    );
  }
  const review = mode === "fixed-selection-review";
  if (review) {
    const seed = await find(".task-row input");
    seed.click();
    await waitFor(() => seed.checked && !seed.disabled);
    (await find(".chosen-tasks > summary")).click();
    await find(".chosen-tasks [data-member]");
    trace.seed = id(seed);
  }
  await frame();
  const first = [...document.querySelectorAll(".task-row input")].slice(
    review ? 1 : 0,
    review ? 3 : 2,
  );
  if (review) first[1].scrollIntoView({ block: "nearest" });
  await frame();
  trace.expected = first.map(id);
  trace.points = first.map(center);
  for (const point of trace.points) {
    await clickAt(point);
    await waitFor(() => !document.querySelector(".task-row input:disabled"));
    if (review) {
      await waitFor(() =>
        document.querySelector(".chosen-tasks [data-member]"),
      );
      await frame();
    }
  }
  trace.checked = [...document.querySelectorAll(".task-row input:checked")].map(
    id,
  );
}

(async () => {
  try {
    const title = await find("#quick-title");
    if (mode === "calendar-save") return await calendarSave();
    if (mode === "calendar-toggle") return await calendarToggle();
    if (mode.startsWith("fixed-")) return await fixedTargets(title);
    if (mode.startsWith("held-")) {
      await exerciseHandoff();
      return;
    }
    if (mode.startsWith("drag-")) {
      await exerciseDrag();
      return;
    }
    if (mode.startsWith("invite-")) {
      await exerciseInvitation();
      return;
    }
    if (mode.startsWith("choice-")) {
      await exerciseChoice();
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
    // Do not close WebKit mid-request when the last action refreshes a view.
    // Leave the host and the page error listeners live through the drain.
    try {
      // An idle instant may precede a refresh scheduled by the last reply.
      // Observe two consecutive quiet intervals, bounded by waitFor.
      let previous = dispatched;
      let quiet = 0;
      await waitFor(() => {
        quiet = !inFlight && dispatched === previous ? quiet + 1 : 0;
        previous = dispatched;
        return quiet >= 3;
      });
    } catch {
      trace.errors.push("Native host requests still pending at teardown");
    }
    window.webkit.messageHandlers.done.postMessage(trace);
  }
})();
