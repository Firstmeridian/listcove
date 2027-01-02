import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { transport } from "../ui/transport.mjs";

// Test the control channel independently of browser scheduling. Real pages
// and the Rust host exercise it in detail-order and detail-retry.
class Page extends EventEmitter {
  url() {
    return "test://page";
  }
  exposeFunction(name, fn) {
    this[name] = fn;
  }
  addInitScript() {}
  send(id, op = "get_task") {
    return this.listcoveTestTransport("dispatch", { op, input: { id } });
  }
}
test("controls match one page, operation and input and wait for delivery", async () => {
  const first = new Page(),
    second = new Page();
  const channel = transport(first, async (_, input) => input.id);
  await channel.attach(first, {});
  await channel.attach(second, {});
  const { holdNextReply, requests } = channel.controls;
  const gate = holdNextReply("get_task", (input) => input.id === "A", second);
  try {
    assert.equal((await first.send("A")).result, "A");
    assert.equal((await second.send("B")).result, "B");
    assert.equal((await second.send("A", "other")).result, "A");
    const pending = second.send("A");
    assert.equal(await gate.received, "A");
    assert.equal((await second.send("A")).result, "A");
    gate.release();
    const { observe } = await pending;
    let delivered = false;
    gate.delivered.then(() => {
      delivered = true;
    });
    await first.listcoveObserved(observe);
    assert.equal(delivered, false);
    await second.listcoveObserved(observe);
    assert.equal(await gate.delivered, "A");
    assert.deepEqual(requests("get_task"), [{ id: "A" }]);
    assert.deepEqual(requests("get_task", second), [
      { id: "B" },
      { id: "A" },
      { id: "A" },
    ]);
  } finally {
    gate.release();
    channel.cancel();
  }
});

test("host and predicate errors reject the observer without consuming the next reply", async () => {
  const page = new Page();
  const channel = transport(page, async (_, input) => {
    if (input.id === "bad") throw Error("rejected by host");
    return input.id;
  });
  await channel.attach(page, {});
  const { observeReply } = channel.controls;
  for (const [predicate, error] of [
    [undefined, /rejected by host/],
    [
      () => {
        throw Error("bad matcher");
      },
      /bad matcher/,
    ],
  ]) {
    const wait = observeReply("get_task", predicate);
    await assert.rejects(page.send("bad"), error);
    await assert.rejects(wait, error);
    assert.equal((await page.send("ok")).result, "ok");
  }
});

test("timeout, close and restart release pending commands without resending writes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = new Page();
  const late = Promise.withResolvers();
  const sent = [];
  const channel = transport(page, async (_, input) => {
    sent.push(input.id);
    return input.id === "late" ? late.promise : input.id;
  });
  await channel.attach(page, {});
  const { holdNextRequest, holdNextReply } = channel.controls;
  const timeout = holdNextRequest("save_task");
  const blocked = page.send("never", "save_task");
  await timeout.received;
  t.mock.timers.tick(15001);
  await assert.rejects(blocked, /Timed out/);
  await assert.rejects(timeout.delivered, /Timed out/);
  timeout.release();
  const restart = holdNextReply("save_task");
  const pending = page.send("late", "save_task");
  channel.cancel();
  await assert.rejects(restart.received, /Cancelled/);
  await assert.rejects(pending, /Cancelled/);
  late.resolve("late");
  const close = holdNextReply("save_task");
  const after = page.send("last", "save_task");
  assert.equal(await close.received, "last");
  page.emit("close");
  await assert.rejects(close.delivered, /Cancelled/);
  await assert.rejects(after, /Cancelled/);
  assert.deepEqual(sent, ["late", "last"]);
});
