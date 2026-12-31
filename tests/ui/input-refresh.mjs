export async function refreshDuringInput(
  app,
  field,
  op = "workspace_meta",
  eventName,
  title = "后台新增",
) {
  await field.focus();
  if (op !== "desktop_clock") await app.call("save_task", { task: { title } });
  // Hold a real reply in the WebView. Releasing from the test process
  // cannot reliably place it between native input and React's onChange.
  await field.evaluate(
    async (target, { op, eventName }) => {
      const shell = window.__TAURI_INTERNALS__;
      const invoke = shell.invoke;
      const ready = Promise.withResolvers();
      shell.invoke = async (command, args) => {
        const reply = await invoke(command, args);
        if (command !== "dispatch" || args.op !== op) return reply;
        shell.invoke = invoke;
        const held = Promise.withResolvers();
        document.addEventListener(
          eventName ??
            (target.type === "checkbox" || target.type === "radio"
              ? "click"
              : "input"),
          (event) => {
            if (event.target === target) {
              target.dataset.nativeInput = target.value;
              target.dataset.nativeChecked = String(target.checked);
              held.resolve(reply);
            } else held.reject(Error("Unexpected input target"));
          },
          { capture: true, once: true },
        );
        ready.resolve();
        return held.promise;
      };
      if (op === "desktop_clock") window.dispatchEvent(new Event("focus"));
      else window.listcoveNotify();
      await ready.promise;
    },
    { op, eventName },
  );
}

// Enable native type-to-select with unambiguous single-letter keys after reload.
export async function useEnglish(page) {
  await page.evaluate(() => {
    const key = "listcove.preferences";
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), lang: "en" }),
    );
  });
}
