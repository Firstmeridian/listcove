// Fixed form actions for desktop_pair.rs. Workspaces and data exchanges use product UI controls.
(async () => {
  const wait = async (read, description) => {
    const deadline = Date.now() + 20000;
    do {
      const result = read();
      if (result) return result;
      const alert = document.querySelector("[role=alert]");
      if (alert?.textContent) throw Error(alert.textContent);
      await new Promise((resolve) => setTimeout(resolve, 75));
    } while (Date.now() < deadline);
    throw Error("Timed out waiting for " + description);
  };
  const one = (selector) => document.querySelector(selector);
  const get = (selector) => wait(() => one(selector), selector);
  const click = async (selector) => (await get(selector)).click();
  const press = async (zh, en) => {
    const button = await wait(
      () =>
        [...document.querySelectorAll("button")].find(
          (node) =>
            !node.disabled && [zh, en].includes(node.textContent.trim()),
        ),
      en,
    );
    button.click();
  };
  const field = (node, value) => {
    const proto =
      node instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const tasks = () => [...document.querySelectorAll(".task-content")];
  const row = (title) =>
    tasks().find((el) => el.querySelector("strong")?.textContent === title);
  const detail = async (title) => {
    await click('[data-nav="all"]');
    (await wait(() => row(title), "task " + title)).click();
    const name = await get("#detail-title");
    const form = name.closest("form");
    return { name, notes: form.querySelector("textarea"), form };
  };
  const devices = () => click('[data-nav="devices"]');
  const codes = () => [...document.querySelectorAll(".page-stack code")];
  const peer = (id) =>
    [...document.querySelectorAll(".device")].find(
      (n) => n.querySelector("code")?.textContent === id,
    );
  const manual = () => get('input[list="discovered"]');
  const emit = (payload) =>
    window.__TAURI_INTERNALS__.invoke("plugin:event|emit", {
      event: "qc-pair-reply",
      payload,
    });
  const actions = {
    async device() {
      await devices();
      const toggle = await get(".section-body label.check input");
      if (toggle.checked) toggle.click();
      await wait(
        () => !toggle.checked && !toggle.disabled,
        "automatic sync disabled",
      );
      const endpoint = await wait(
        () => one(".section-body p.meta")?.textContent.split("·").pop().trim(),
        "endpoint",
      );
      return { id: codes()[0].textContent, endpoint, auto: toggle.checked };
    },
    async create({ title }) {
      await click('[data-nav="all"]');
      const input = await get("#quick-title");
      input.focus();
      field(input, title);
      await click('.composer button[type="submit"]');
      await wait(() => row(title), "saved task");
      return { title };
    },
    async invite() {
      await press("创建限时邀请", "Create temporary invitation");
      const ticket = await wait(
        () => one("textarea[readonly]")?.value,
        "invitation text",
      );
      return { ticket, qr: !!one("svg.invite-code") };
    },
    async request({ ticket, endpoint }) {
      field(await get("textarea:not([readonly])"), ticket);
      if (endpoint) field(await manual(), endpoint);
      await press("请求加入", "Request to join");
      await wait(
        () =>
          [...document.querySelectorAll("button")].some((b) =>
            ["完成配对", "Finish pairing"].includes(b.textContent.trim()),
          ),
        "confirmation prompt",
      );
      return true;
    },
    async confirm({ id }) {
      await wait(
        () => codes().some((c) => c.textContent === id),
        "candidate fingerprint",
      );
      await press("确认此设备", "Confirm this device");
      return true;
    },
    async finish({ id }) {
      await press("完成配对", "Finish pairing");
      await wait(() => peer(id), "paired device");
      return true;
    },
    async edit({ title, notes, fieldName, value }) {
      const form = await detail(title);
      if (form.name.value !== title || form.notes.value !== notes)
        throw Error("Unexpected starting values");
      field(fieldName === "title" ? form.name : form.notes, value);
      form.form.querySelector('button[type="submit"]').click();
      await wait(() => !one("#detail-title"), "local save");
      return true;
    },
    async read({ title }) {
      const view = await detail(title);
      const result = {
        title: view.name.value,
        notes: view.notes.value,
        count: tasks().length,
      };
      await press("取消", "Cancel");
      await wait(() => !one("#detail-title"), "close details");
      return result;
    },
    async reconnect({ id, endpoint }) {
      if (endpoint) field(await manual(), endpoint);
      const row = await wait(() => peer(id), "direct peer");
      row.querySelector("button").click();
      await wait(
        () =>
          one('[role="status"]')?.textContent.match(
            /同步请求已处理|Sync attempt finished/,
          ),
        "manual sync completion",
      );
      return true;
    },
    async peerStatus({ id, expected }) {
      const label =
        expected === "synced"
          ? /^(双方已确认|Acknowledged by both devices)/
          : /^(等待对端|Waiting for peer)/;
      const text = await wait(() => {
        const state = peer(id)?.querySelector("span")?.textContent;
        return state && label.test(state) ? state : null;
      }, "peer status " + expected);
      return { peer: id, text };
    },
  };
  window.qcPairStep = async ({ action, ...args }) => {
    try {
      await emit({ action, result: await actions[action](args) });
    } catch (e) {
      await emit({ action, error: String(e) });
    }
  };
  await wait(() => one('[data-nav="all"]'), "application");
  await emit({ ready: true, url: location.href });
})();
