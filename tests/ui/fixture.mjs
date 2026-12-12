import { test as base, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// The test substitutes only the WebView transport and the OS file picker.
// Every business operation runs the same Rust local_command as the desktop.
function startHost(directory) {
  const binary =
    process.env.LISTCOVE_FORM_DRIVER ||
    path.resolve(
      "target/debug/examples/form_driver" +
        (process.platform === "win32" ? ".exe" : ""),
    );
  const processHost = spawn(binary, [directory], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = [];
  const closed = new Promise((resolve) => processHost.once("close", resolve));
  const rejectAll = (e) => {
    while (replies.length) replies.shift().reject(e);
  };
  processHost.on("error", rejectAll);
  processHost.on("close", () => rejectAll(Error("Rust form driver closed")));
  createInterface({ input: processHost.stdout }).on("line", (line) => {
    const next = replies.shift();
    const reply = JSON.parse(line);
    if ("error" in reply) next.reject(Error(reply.error));
    else next.resolve(reply.ok);
  });
  return {
    command: (op, input = {}) =>
      new Promise((resolve, reject) => {
        // A refresh timer may fire after stop() ended stdin but before the
        // process exits. Never enqueue that request on a closed transport.
        if (processHost.exitCode !== null || !processHost.stdin.writable) {
          reject(Error("Rust form driver stopped"));
          return;
        }
        replies.push({ resolve, reject });
        processHost.stdin.write(JSON.stringify({ op, input }) + "\n");
      }),
    stop: async () => {
      processHost.stdin.end();
      await closed;
    },
  };
}
const test = base.extend({
  app: async ({ page }, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "listcove-form-"));
    let workspace = path.join(directory, "工作区 A");
    let host = startHost(workspace);
    const files = { open: null, save: null };
    const heldReplies = new Map();
    const failures = new Set();
    async function attachPage(page) {
      await page.exposeFunction("listcoveTestTransport", async (cmd, args) => {
        if (cmd === "dispatch") {
          if (failures.delete(args.op)) throw Error("模拟读取失败 " + args.op);
          const pending = heldReplies.get(args.op);
          const hold = pending?.matches(args.input);
          if (hold) heldReplies.delete(args.op);
          const result = await host.command(args.op, args.input);
          if (hold) {
            pending.received.resolve(result);
            await pending.resume.promise;
          }
          return result;
        }
        if (cmd.startsWith("plugin:event|")) return 1;
        if (cmd === "plugin:dialog|open") return files.open;
        if (cmd === "plugin:dialog|save") {
          const before = files.beforeSave;
          files.beforeSave = null;
          if (before) await before();
          return files.save;
        }
        throw Error("Unexpected native invocation " + cmd);
      });
      await page.addInitScript(() => {
        window.__TAURI_INTERNALS__ = {
          invoke: (cmd, args) => window.listcoveTestTransport(cmd, args),
          transformCallback: () => 1,
          unregisterCallback: () => {},
        };
      });
      await page.goto("/");
      await expect(page.locator("#quick-title")).toBeVisible();
    }
    try {
      await attachPage(page);
      await use({
        page,
        files,
        directory,
        openWindow: async () => {
          const second = await page.context().newPage();
          await attachPage(second);
          return second;
        },
        failNextRead: (op) => failures.add(op),
        holdNextReply: (op, matches = () => true) => {
          const received = Promise.withResolvers();
          const resume = Promise.withResolvers();
          heldReplies.set(op, { matches, received, resume });
          return { received: received.promise, release: resume.resolve };
        },
        get workspace() {
          return workspace;
        },
        call: (...args) => host.command(...args),
        restart: async (fresh = false) => {
          await host.stop();
          if (fresh) workspace = path.join(directory, "fresh");
          host = startHost(workspace);
          await page.reload();
        },
      });
    } finally {
      await host.stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
});
async function draftCategory(context, kind, name) {
  await context.getByRole("button", { name: kind, exact: true }).click();
  const action = kind === "标签" ? "新增标签" : "新建清单";
  await context.getByRole("button", { name: action, exact: true }).click();
  const field = context.getByRole("textbox", { name: action, exact: true });
  await field.fill(name);
  await field.press("Enter");
}
async function jump(page, id) {
  await page.locator('[data-nav="' + id + '"]').click();
}
async function newTask(page, title) {
  await page.locator("#quick-title").fill(title);
  await page.locator("#quick-title").press("Enter");
  await expect(
    page.locator(".task-content").filter({ hasText: title }),
  ).toBeVisible();
}
const quick = (p) => p.locator(".composer");

export { test, expect, jump, newTask, draftCategory, quick };
