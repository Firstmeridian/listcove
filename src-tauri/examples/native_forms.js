// Fixed acceptance actions in the real desktop webview. Compiled only into the test example.
(async () => {
  const wait = async (read) => {
    const end = Date.now() + 15000;
    do {
      const result = await read();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 60));
    } while (Date.now() < end);
    throw Error("Timed out waiting for " + read.toString().slice(0, 120));
  };
  await wait(() => window.__TAURI_INTERNALS__?.invoke);
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const emit = (event, payload) => invoke("plugin:event|emit", { event, payload });
  try {
    const findTask = (title) => [...document.querySelectorAll(".task-content")].find((node) => node.textContent.includes(title));
    const title = "ListCove from native window";
    // Return to the unfiltered built-in view. The example uses a dedicated test workspace.
    (await wait(() => document.querySelector('[data-nav="all"]'))).click();
    // The composer can mount before the initial view and clock are ready.
    // Match a real user's ability to focus it before sending any input.
    const field = await wait(() => {
      const input = document.querySelector("#quick-title:enabled");
      if (!document.querySelector('[data-nav="all"][aria-current="page"]') ||
          !document.querySelector('.tasks[aria-busy="false"]') ||
          !input?.getClientRects().length || input.closest("[inert]")) return;
      return input;
    });
    // Keep the same desktop identity through both reads and the second caller.
    const meta = await invoke("dispatch", {op:"workspace_meta",input:{}});
    const owner = {expected_workspace_id:meta.workspace_id, expected_writer_id:meta.writer_id};
    field.focus();
    if (document.activeElement !== field) throw Error("Quick add did not take focus");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, title);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    (await wait(() => document.querySelector('.composer button[type="submit"]'))).click();
    await wait(() => findTask(title));
    const snapshot = await invoke("dispatch", {op:"snapshot",input:owner});
    const task = snapshot.tasks.find(t => t.title === title);
    if (!task) throw Error("Form result absent in the native workspace");
    await emit("qc-form-created",task.id);
    (await wait(() => findTask("ListCove MCP to window"))).click();
    const detail = await wait(() => document.querySelector("#detail-title"));
    if (detail.value !== "ListCove MCP to window") throw Error("Wrong task in detail form");
    const form = detail.closest("form");
    const area = form.querySelector("textarea");
    const notes = area.value;
    if (notes !== "MCP read native task " + task.id) throw Error("Detail form does not contain MCP-written notes");
    const updated = await invoke("dispatch", {op:"snapshot",input:owner});
    const mcpRows = updated.tasks.filter(t => t.title === detail.value && t.notes === notes);
    if (mcpRows.length !== 1) throw Error("Expected one MCP-created task");
    const times = [...form.querySelectorAll('input[type="datetime-local"]')].map(node => node.value);
    const instant = new Date("2016-12-31T23:59:59Z");
    const minute = new Date(instant.getTime() - instant.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    if (times.length !== 2 || times.some(value => value !== minute)) throw Error("Incorrect local leap-second minute");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, "Only the notes changed");
    area.dispatchEvent(new Event("input", { bubbles: true }));
    // Open the actual application menu while a draft is active.
    await emit("qc-open-about", document.documentElement.lang);
    const aboutRows = async () => {
      const rows = await wait(() => document.querySelectorAll("dialog.about dd").length === 3 && document.querySelectorAll("dialog.about dd"));
      const fields = [...rows].map(row => row.textContent);
      document.querySelector("dialog.about .dialog-title button").click();
      await wait(() => !document.querySelector("dialog.about"));
      return fields;
    };
    const aboutMenu = await aboutRows();
    if (!detail.isConnected || area.value !== "Only the notes changed") throw Error("About replaced the draft");
    form.querySelector('button[type="submit"]').click();
    await wait(() => !detail.isConnected);
    (await wait(() => document.querySelector('[data-nav="settings"]'))).click();
    const entry = await wait(() => document.querySelector("main:not([inert]) .about-link"));
    const entryVersion = entry.querySelector("small")?.textContent;
    if (!entryVersion || entryVersion !== aboutMenu[0]) throw Error("Settings version differs from About");
    entry.click();
    const aboutSettings = await aboutRows();
    if (JSON.stringify(aboutMenu) !== JSON.stringify(aboutSettings)) throw Error("About build information differs");
    // Exercise the actual Tauri event path with a distinct caller ID.
    // The browser suite controls the relative timing of two separate pages.
    document.querySelector('[data-nav="ai"]').click();
    const client = (name) => [...document.querySelectorAll("details.client summary")].find(node => node.textContent.includes(name));
    await wait(() => client("native-window-acceptance"));
    const origin = crypto.randomUUID();
    const {id} = await invoke("dispatch", {op:"ai_create", origin, input:{
      name:"native-event-client", ...owner, request_id:crypto.randomUUID()
    }});
    // Unique names keep the exact ID in the expandable client details.
    const issued = () => [...document.querySelectorAll("details.client")].find(node =>
      node.querySelector("summary")?.textContent.includes("native-event-client") && node.textContent.includes(id));
    await wait(issued);
    await invoke("dispatch", {op:"ai_revoke", origin, input:{id, ...owner}});
    await wait(() => !issued() && !client("native-event-client") && client("native-window-acceptance"));
    await emit("qc-native-result", {passed:true, accessEvents:true, entryVersion, aboutMenu, aboutSettings, displayed_times:times, mcp_task_id:mcpRows[0].id, detail_notes:notes, page_url:location.href, window_title:document.title, form_task_id:task.id,
      mcp_task_opened:detail.value, viewport:[window.innerWidth,window.innerHeight]});
  } catch (error) {
    await emit("qc-native-result", {passed:false,error:String(error?.message ?? error),visible_text:document.body.innerText.slice(0,320)});
  }
})();
