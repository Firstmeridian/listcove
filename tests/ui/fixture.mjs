import { test as base, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { transport } from "./transport.mjs";

const quickDiagnostics = new WeakMap();
const protectPage = new WeakMap();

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
  app: async ({ page }, use, testInfo) => {
    const directory = await mkdtemp(path.join(tmpdir(), "listcove-form-"));
    let workspace = path.join(directory, "工作区 A");
    let host = startHost(workspace);
    const files = { open: null, save: null };
    let sensitive = false;
    const channel = transport(page, (op, input) => {
      if (op === "ai_create" || op === "sync_join" || op === "sync_invite")
        sensitive = true;
      return host.command(op, input);
    });
    async function attachPage(page) {
      await channel.attach(page, files);
      protectPage.set(page, () => {
        sensitive = true;
      });
      quickDiagnostics.set(page, () => {
        const changes = channel.checkpoint(page);
        const origin = host;
        return (title) => {
          sensitive = true;
          return diagnoseQuickAdd(page, title, changes(), origin);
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
        ...channel.controls,
        get workspace() {
          return workspace;
        },
        call: (...args) => host.command(...args),
        owner: async () => {
          const { workspace_id, writer_id } =
            await host.command("workspace_meta");
          return {
            expected_workspace_id: workspace_id,
            expected_writer_id: writer_id,
          };
        },
        restart: async (fresh = false, { keepOtherWindows = false } = {}) => {
          // A secondary renderer can outlive the original directory. Keep
          // that window's gated messages only when testing this boundary.
          channel.cancel(keepOtherWindows ? page : undefined);
          await host.stop();
          if (fresh) workspace = path.join(directory, "fresh");
          host = startHost(workspace);
          await page.reload();
        },
      });
    } finally {
      // Do not append a whole page (potentially containing a one-time
      // credential or a draft) to the failure report in this worker.
      if (sensitive && testInfo.errors.length)
        process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
      channel.cancel();
      await host.stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
});
// Match the entire desktop precondition, including an explicit tombstone.
// Tests supply the original list read, never a post-write request field.
export function reviewedList(list, extension = false) {
  const name = list.deleted ? null : list.name;
  const qualifier = list.qualifiers?.["zh-CN"];
  return {
    expected_lists: {
      lang: "zh-CN",
      ...(extension &&
        name &&
        !qualifier && {
          observed_at: expect.stringMatching(/^[0-9a-f]{64}(,[0-9a-f]{64})*$/),
        }),
      items: {
        [list.id]:
          name === null ? null : { name, ...(qualifier && { qualifier }) },
      },
    },
  };
}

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
  // During capture, the outgoing page can still show the same task as
  // the destination. Wait for the route change, not for a particular read.
  await page.locator("main:not([inert])").waitFor({ state: "attached" });
}
async function diagnoseQuickAdd(page, title, changes, host) {
  const saves = changes.filter((c) => c.op === "save_task");
  const reads = changes.filter((c) => c.op === "search_tasks");
  const dispatched = saves.filter((c) => c.dispatched);
  // Read by the actual receipt ID, never by a potentially duplicate title.
  // Unavailable readback or an ambiguous outcome stays unknown.
  let stored = saves.every((c) => c.failed && !c.dispatched) ? false : null;
  let storedMatches = null;
  if (dispatched.length === 1 && dispatched[0].taskId) {
    const id = dispatched[0].taskId;
    const task = await host.command("get_task", { id }).catch(() => null);
    if (task?.id === id) {
      stored = true;
      storedMatches = task.title === title;
    }
  }
  const view = await page
    .evaluate((title) => {
      const field = document.querySelector("#quick-title");
      return {
        fieldMatches: field ? field.value === title : null,
        alert: document.querySelector('.composer [role="alert"]')
          ? "form"
          : document.querySelector('[role="alert"]')
            ? "page"
            : "none",
      };
    }, title)
    .catch(() => null);
  return {
    view,
    saves: saves.length,
    submittedMatches:
      saves.length === 1 ? saves[0].input.task?.title === title : null,
    dispatched: dispatched.length,
    stored,
    storedMatches,
    queries: reads.length,
    queryErrors: reads.filter((c) => c.failed).length,
  };
}
export function watchQuickAdd(page) {
  return quickDiagnostics.get(page)();
}
async function newTask(page, title) {
  const diagnose = watchQuickAdd(page);
  let phase = "fill";
  try {
    await page.locator("#quick-title").fill(title);
    phase = "submit";
    await page.locator("#quick-title").press("Enter");
    phase = "list";
    await expect(
      page.locator(".task-content").filter({ hasText: title }),
    ).toBeVisible();
  } catch {
    // Playwright's locator errors include the supplied title. Keep only
    // the failing action and non-content observations in the PR report.
    const evidence = await diagnose(title);
    throw new Error(
      "Quick add failed " + JSON.stringify({ phase, ...evidence }),
    );
  }
}
const quick = (p) => p.locator(".composer");

export { test, expect, jump, newTask, draftCategory, quick, startHost };

// A failed locator.fill can print its argument. Mark the page sensitive
// before the first input, even if the subsequent join is never dispatched.
export async function pasteInvitation(page, invitation) {
  protectPage.get(page)();
  const input = page.getByLabel("在新设备粘贴邀请");
  await expect(input).toBeEditable();
  try {
    await input.fill(invitation);
  } catch {
    throw Error("Unable to enter the temporary invitation");
  }
}

export async function hold(page, control, keyboard = false) {
  await expect(control).toBeEnabled();
  if (keyboard) {
    await control.focus();
    await expect(control).toBeFocused();
    await page.keyboard.down("Space");
    return () => page.keyboard.up("Space");
  }
  await control.hover();
  await page.mouse.down();
  return () => page.mouse.up();
}
