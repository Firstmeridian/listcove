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
// Every business operation runs the same Rust desktop_command as the desktop.
function startHost(directory, onSpawn) {
  const binary =
    process.env.LISTCOVE_FORM_DRIVER ||
    path.resolve(
      "target/debug/examples/form_driver" +
        (process.platform === "win32" ? ".exe" : ""),
    );
  const processHost = spawn(binary, [directory], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (onSpawn) processHost.once("spawn", onSpawn);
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
    if ("error" in reply)
      next.reject(Object.assign(Error(reply.error), { refused: true }));
    else next.resolve(reply.ok);
  });
  return {
    command: (op, input = {}, desktop = false, ticket, test_now, window) =>
      new Promise((resolve, reject) => {
        // A refresh timer may fire after stop() ended stdin but before the
        // process exits. Never enqueue that request on a closed transport.
        if (processHost.exitCode !== null || !processHost.stdin.writable) {
          reject(Error("Rust form driver stopped"));
          return;
        }
        replies.push({ resolve, reject });
        processHost.stdin.write(
          JSON.stringify({ op, input, desktop, ticket, test_now, window }) +
            "\n",
        );
      }),
    stop: async () => {
      processHost.stdin.end();
      await closed;
    },
  };
}
// Keep the first opening per worker and any opening failure. All timestamps
// are milliseconds since before spawn, measured outside the browser clock.
// Node's spawn event alone says nothing about workspace availability.
let reportedStartup = false;
const test = base.extend({
  app: async ({ page }, use, testInfo) => {
    const directory = await mkdtemp(path.join(tmpdir(), "listcove-form-"));
    let workspace = path.join(directory, "工作区 A");
    const start = performance.now();
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100;
    const opening = { first: null, directory: null, ready: null };
    let host = startHost(workspace, () => {
      opening.spawn = elapsed();
    });
    const files = { open: null, save: null };
    let sensitive = false;
    const channel = transport(page, (op, input, ticket, now, window) => {
      if (op === "ai_create" || op === "sync_join" || op === "sync_invite")
        sensitive = true;
      const watch =
        opening.ready === null &&
        (!opening.first || (op === "workspace_meta" && !opening.directory));
      const request = watch && elapsed();
      const reply = host.command(op, input, true, ticket, now, window);
      if (watch) {
        const timing = {
          op: [
            "desktop_clock",
            "workspace_meta",
            "search_tasks",
            "list_timezones",
          ].includes(op)
            ? op
            : "other",
          request,
          result: "pending",
        };
        opening.first ??= timing;
        if (op === "workspace_meta") opening.directory = timing;
        const finish = (result) =>
          Object.assign(timing, { result, reply: elapsed() });
        reply.then(
          () => finish("ok"),
          () => finish("error"),
        );
      }
      return reply;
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
      if (opening.ready === null) opening.navigate = elapsed();
      await page.goto("/");
      if (opening.ready === null) opening.loaded = elapsed();
      await expect(page.locator("#quick-title")).toBeVisible();
    }
    try {
      try {
        await attachPage(page);
        opening.ready = elapsed();
      } finally {
        if (!reportedStartup || opening.ready === null) {
          testInfo.annotations.push({
            type: "startup-ms",
            description: JSON.stringify({ ...opening, observed: elapsed() }),
          });
          reportedStartup = true;
        }
      }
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
        qualifier?.group_id === undefined && {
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

// The transport can report failure *before* the queued invocation reaches
// the host. The real invocation remains observable through the usual gates.
// Use the same text as an actual refusal to ensure the envelope decides.
export async function loseContact(page, op) {
  await page.evaluate((op) => {
    const bridge = window.__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    bridge.invoke = async function (cmd, args) {
      if (cmd === "dispatch" && args?.op === op) {
        bridge.invoke = invoke;
        void invoke.call(this, cmd, args).catch(() => {});
        throw Error("stale_version");
      }
      return invoke.call(this, cmd, args);
    };
  }, op);
}
