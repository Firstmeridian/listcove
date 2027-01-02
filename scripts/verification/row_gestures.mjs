// From the repository root after building dist and the form_driver example:
// node scripts/verification/row_gestures.mjs [OLD_DIST OLD_FORM_DRIVER]
// Compare real releases first. A separate temporary Vite build counts
// work at the active decision, without adding diagnostics to the product.
import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { build, preview } from "vite";
import { hold, jump, startHost } from "../../tests/ui/fixture.mjs";
import { transport } from "../../tests/ui/transport.mjs";

async function countBuild(outDir) {
  const probes = [
    [
      "row-decisions.ts",
      "const topics = ",
      "window.work.described += tasks.length; ",
    ],
    ["row-decisions.ts", "tasks.map((task) => task.id)", null],
    ["task-list.tsx", "display.orderKey()", null],
    [
      "task-list.tsx",
      "display.rows.forEach((row, i) => {",
      "window.work.targets += display.rows.length; ",
    ],
  ];
  let hits = 0;
  await build({
    logLevel: "silent",
    build: { outDir },
    plugins: [
      {
        name: "measure-manual-order",
        enforce: "pre",
        transform(source, id) {
          for (const [name, match, insert] of probes) {
            if (!id.endsWith("/src/" + name)) continue;
            assert.equal(
              source.split(match).length,
              2,
              "Update counter: " + match,
            );
            const replacement = insert
              ? insert + match
              : name === "task-list.tsx"
                ? "(window.work.decisions++, " + match + ")"
                : "(window.work.orders++, window.work.members += tasks.length, " +
                  match +
                  ")";
            source = source.replace(match, replacement);
            hits++;
          }
          return source;
        },
      },
    ],
  });
  assert.equal(hits, probes.length);
}

async function seed(root, count, lists, ties) {
  const host = startHost(root),
    ids = [];
  try {
    let list;
    for (let i = 0; i < lists; i++) {
      const item = await host.command("create_list", {
        name: "Batch " + Math.floor(i / 2),
      });
      list ??= item.id;
    }
    for (let i = 0; i < count; i += 50) {
      const tasks = Array.from({ length: Math.min(50, count - i) }, (_, j) => ({
        title: ties ? "Review" : "Review " + (i + j),
        list_id: list,
      }));
      const batch = await host.command("create_tasks", { tasks });
      ids.push(...batch.tasks.map((task) => task.id));
    }
    await host.command("reorder", { list_id: list, order: ids });
    return { count, lists, ties, list, ids };
  } finally {
    await host.stop();
  }
}

async function sample(browser, root, spec, kind, dist, driver) {
  const { count, lists, ties, ids, list } = spec;
  const work = join(root, kind);
  await cp(join(root, "seed"), work, { recursive: true });
  const server = await preview({
    logLevel: "silent",
    build: { outDir: dist },
    preview: { host: "127.0.0.1", port: 15531, strictPort: true },
  });
  const page = await browser.newPage({
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
    viewport: { width: 1040, height: 760 },
  });
  page.setDefaultTimeout(10000);
  process.env.LISTCOVE_FORM_DRIVER = driver;
  let host = startHost(work);
  // As in the product fixture, only browser requests use the desktop bridge.
  const channel = transport(page, (op, input, ticket, now, window) =>
    host.command(op, input, true, ticket, now, window),
  );
  const { requests, notify, observeReply } = channel.controls;
  const reset = () =>
    (window.work = {
      described: 0,
      orders: 0,
      members: 0,
      decisions: 0,
      targets: 0,
    });
  // The browser clock may be controlled by tests. Observe the renderer
  // main thread separately from end-to-end wall time on the Node clock.
  const client =
    kind === "count" ? null : await page.context().newCDPSession(page);
  await client?.send("Performance.enable", { timeDomain: "threadTicks" });
  const sampleMetrics = async () => {
    if (!client) return null;
    const { metrics } = await client.send("Performance.getMetrics");
    return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  };
  const timed = {},
    rendererCpuMs = {},
    jsHeapBytes = {};
  const counts = {};
  let metrics, mark;
  const checkpoint = async (name) => {
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    timed[name] = Math.round(performance.now() - mark);
    const next = await sampleMetrics();
    if (next) {
      rendererCpuMs[name] = Math.round(
        (next.TaskDuration - metrics.TaskDuration) * 1000,
      );
      jsHeapBytes[name] = next.JSHeapUsedSize;
      metrics = next;
    }
    counts[name] = await page.evaluate(() => window.work);
    await page.evaluate(reset);
    mark = performance.now();
  };
  const rows = page.locator(".tasks[aria-busy=false] .task-row");
  const refresh = async (id, patch, n = count) => {
    await host.command("update_task", { id, ...patch });
    const read = observeReply("search_tasks");
    await notify();
    await read;
    await expect(rows).toHaveCount(n);
  };
  const down = rows.first().locator(".move-buttons button").last();
  const [a, b, ...rest] = ids;
  const swapped = [b, a, ...rest];
  const visible = async (order) => {
    await expect(rows).toHaveCount(order.length);
    await expect(rows.first().locator(".task-content")).toHaveId(
      "task-entry-" + order[0],
    );
  };
  try {
    await page.addInitScript(reset);
    await channel.attach(page, {});
    metrics = await sampleMetrics();
    mark = performance.now();
    await page.goto(server.resolvedUrls.local[0]);
    await jump(page, "list/" + list);
    await visible(ids);
    await expect(down).toBeEnabled();
    await checkpoint("cold");
    await refresh(a, { notes: "idle" });
    await checkpoint("idle");
    const release = await hold(page, down, true);
    await refresh(a, { notes: "held" });
    const saved = observeReply("reorder");
    await release();
    await saved;
    await visible(swapped);
    await checkpoint("button");
    const grip = rows.first().locator("[draggable=true]");
    await grip.hover();
    const r = await grip.boundingBox();
    await page.mouse.down();
    await page.mouse.move(r.x - 10, r.y + r.height / 2, { steps: 6 });
    await refresh(b, { notes: "drag" });
    const target = await rows.nth(1).boundingBox();
    const dragged = observeReply("reorder");
    await page.mouse.move(target.x + 50, target.y + target.height / 2, {
      steps: 12,
    });
    await page.mouse.move(target.x + 51, target.y + target.height / 2);
    await page.mouse.up();
    await dragged;
    await visible(ids);
    await checkpoint("drag");
    assert.deepEqual(
      requests("reorder").map((v) => v.order),
      [swapped, ids],
    );
    if (kind !== "baseline") {
      const cancel = await hold(page, down, true);
      await refresh(ids.at(-1), { list_id: "inbox" }, count - 1);
      await cancel();
      await expect(
        page.getByRole("status").filter({ hasText: "操作期间内容已更新" }),
      ).toBeVisible();
      assert.equal(requests("reorder").length, 2);
      await checkpoint("cancel");
      await refresh(ids.at(-1), { list_id: list });
      const retry = observeReply("reorder");
      await down.click();
      await retry;
      await visible(swapped);
      await checkpoint("retry");
      assert.deepEqual(
        requests("reorder").map((v) => v.order),
        [swapped, ids, swapped],
      );
      await host.stop();
      host = startHost(work);
      const meta = await host.command("workspace_meta");
      assert.deepEqual(meta.views.find((v) => v.id === list).order, swapped);
      assert.equal((await host.command("get_task", { id: a })).notes, "held");
      assert.equal((await host.command("get_task", { id: b })).notes, "drag");
    }
    if (kind === "count") {
      for (const name of ["cold", "idle"]) {
        assert.equal(counts[name].members, 0);
        assert.equal(counts[name].decisions, 0);
      }
      for (const name of ["button", "drag", "cancel"]) {
        const observed = counts[name];
        assert.equal(observed.orders, 2);
        assert.equal(observed.members, 2 * count - Number(name === "cancel"));
        assert.ok(observed.decisions > 1 && observed.decisions < count);
        assert.equal(observed.targets, name === "drag" ? count : 0);
      }
      assert.equal(counts.retry.orders, 1);
    }
    console.log(
      JSON.stringify({
        count,
        lists,
        ties,
        kind,
        ...(kind === "count"
          ? { counts }
          : { ms: timed, rendererCpuMs, jsHeapBytes }),
      }),
    );
  } finally {
    channel.cancel();
    await page.close();
    await host.stop();
    await server.close();
  }
}

const args = process.argv.slice(2);
assert.ok(args.length === 0 || args.length === 2);
const current = resolve(
  process.env.LISTCOVE_FORM_DRIVER || "target/debug/examples/form_driver",
);
const tmp = await mkdtemp(join(tmpdir(), "listcove-row-cost-"));
const measured = join(tmp, "instrumented");
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.LISTCOVE_CHROMIUM || undefined,
  });
  await countBuild(measured);
  for (const [n, k, ties] of [
    [12, 3, false],
    [100, 10, false],
    [500, 10, false],
    [500, 100, false],
    [500, 100, true],
  ]) {
    const root = join(tmp, [n, k, ties].join("-"));
    process.env.LISTCOVE_FORM_DRIVER = current;
    const spec = await seed(join(root, "seed"), n, k, ties);
    if (args.length)
      await sample(
        browser,
        root,
        spec,
        "baseline",
        resolve(args[0]),
        resolve(args[1]),
      );
    await sample(browser, root, spec, "candidate", resolve("dist"), current);
    await sample(browser, root, spec, "count", measured, current);
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
