// Injected only into the private WKWebView. Do not read or write the OS pasteboard.
async function exerciseInvitation() {
  const el = (selector) => document.querySelector(selector);
  const button = (label) =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === label && !b.disabled,
    );
  const field = () => el("textarea[readonly]");
  const hidden = () =>
    !field() &&
    !el("svg.invite-code") &&
    !button("复制邀请") &&
    ![...document.querySelectorAll("p")].some((p) =>
      p.textContent.includes("有效至"),
    );
  const copied = () =>
    [...document.querySelectorAll("[role=status]")].some((p) =>
      p.textContent.includes("邀请已复制"),
    );
  let original;
  Object.assign(trace, { attempts: 0, copies: 0, match: false });
  const record = (text) => {
    trace.copies++;
    trace.match = text === original;
  };
  const clipboard =
    mode === "invite-selection"
      ? undefined
      : {
          writeText: async (text) => {
            trace.attempts++;
            record(text);
          },
        };
  document.execCommand = (op) => {
    trace.attempts++;
    if (clipboard || op !== "copy") return false;
    const input = document.activeElement;
    record(input.value.slice(input.selectionStart, input.selectionEnd));
    return true;
  };
  if (clipboard && mode !== "invite-text")
    clipboard.write = async ([item]) => {
      trace.attempts++;
      const refresh = mode.endsWith("-refresh");
      if (mode.startsWith("invite-denied") && !refresh) throw Error("Denied");
      const text = await (await item.getType("text/plain")).text();
      if (refresh) {
        // Emulate an independent notification after verification. The
        // permission prompt outlives a real read of the same session.
        await waitFor(field);
        const bridge = window.__TAURI_INTERNALS__;
        const invoke = bridge.invoke;
        let confirmed = false;
        bridge.invoke = async (cmd, args) => {
          const reply = await invoke(cmd, args);
          if (cmd === "dispatch" && args.op === "sync_status") {
            bridge.invoke = invoke;
            await waitFor(hidden);
            confirmed = true;
          }
          return reply;
        };
        window.refreshInvite();
        await waitFor(() => confirmed && field());
        trace.sameInvitation = field().value === original && text === original;
        if (mode.startsWith("invite-denied")) throw Error("Denied");
      }
      record(text);
    };
  Object.defineProperty(navigator, "clipboard", { value: clipboard });
  if (navigator.clipboard !== clipboard)
    throw Error("Clipboard isolation failed");
  (await find('[data-nav="devices"]')).click();
  (await waitFor(() => button("创建限时邀请"))).click();
  await waitFor(() => field() && el("svg.invite-code") && button("确认此设备"));
  original = field().value;
  if (!original) throw Error("No invitation");
  target = await waitFor(() => button("复制邀请"));
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.focus();
  trace.focused = document.activeElement === target;
  target.addEventListener(
    "click",
    (e) => {
      trace.trusted = e.isTrusted;
      if (mode === "invite-expired") Date.now = () => expires;
      replaceAtRead = mode.endsWith("-replaced");
    },
    { once: true },
  );
  if (mode === "invite-item" || mode === "invite-expired") {
    const r = target.getBoundingClientRect();
    window.webkit.messageHandlers.mouse.postMessage([
      r.x + r.width / 2,
      r.y + r.height / 2,
    ]);
  } else window.webkit.messageHandlers.space.postMessage("press");
  await waitFor(() => trace.trusted && button("创建限时邀请"));
  const invalid = mode === "invite-expired" || mode.endsWith("-replaced");
  await waitFor(() =>
    invalid
      ? hidden()
      : mode.startsWith("invite-denied")
        ? el("[role=alert]")
        : copied(),
  );
  trace.success = copied();
  trace.alert = !!el("[role=alert]");
  (await waitFor(() => button("确认此设备"))).click();
  await waitFor(() => button("移除"));
  trace.hidden = hidden();
}
