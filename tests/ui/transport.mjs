// A page owns each one-shot control. Direct fixture commands never consume
// browser gates. A reply can be held *after* the real Rust command commits.
export function transport(primary, execute) {
  const calls = new WeakMap();
  const gates = new Set();
  let serial = 0;

  function next(mode, op, matches = () => true, page = primary) {
    const signal = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const delivery = Promise.withResolvers();
    // A test may fail before it gets to await its gate.
    signal.promise.catch(() => {});
    resume.promise.catch(() => {});
    delivery.promise.catch(() => {});
    const gate = {
      id: ++serial,
      page,
      mode,
      op,
      matches,
      signal,
      resume,
      // This promise can only resolve after the host result reaches the
      // page. An earlier settlement is necessarily cancellation or error.
      cancelled: delivery.promise,
      finish(error) {
        if (!gates.delete(gate)) return;
        clearTimeout(timer);
        if (error) {
          signal.reject(error);
          resume.reject(error);
          delivery.reject(error);
        } else {
          signal.resolve(gate.result);
          delivery.resolve(gate.result);
          resume.resolve();
        }
      },
    };
    gates.add(gate);
    const timer = setTimeout(
      () =>
        gate.finish(
          new Error(`Timed out waiting for ${op} (${mode}) on ${page.url()}`),
        ),
      15000,
    );
    return {
      received: signal.promise,
      delivered: delivery.promise,
      release() {
        if (gate.started) resume.resolve();
        else gate.finish(new Error(`Cancelled ${op}`));
      },
    };
  }

  function cancel(page) {
    for (const gate of gates) {
      if (!page || gate.page === page)
        gate.finish(new Error(`Cancelled ${gate.op} on page close or restart`));
    }
  }

  let windows = 0;
  async function attach(page, files) {
    const label = "window-" + ++windows;
    const requests = [];
    calls.set(page, requests);
    page.once("close", () => cancel(page));
    await page.exposeFunction("listcoveObserved", (id) => {
      for (const gate of gates) {
        if (gate.page === page && gate.id === id) {
          gate.finish();
          break;
        }
      }
    });
    await page.exposeFunction("listcoveTestTransport", async (cmd, args) => {
      if (cmd === "build_info")
        return {
          version: "0.0.0-test",
          build: null,
          platform: "linux",
          arch: "x86_64",
        };
      if (cmd === "plugin:dialog|open") return files.open;
      if (cmd === "plugin:dialog|save") {
        const before = files.beforeSave;
        files.beforeSave = null;
        if (before) await before();
        return files.save;
      }
      if (cmd !== "dispatch")
        throw Error("Unexpected native invocation " + cmd);
      const { op, input } = args;
      const call = { op, input };
      requests.push(call);
      const gate = [...gates].find((g) => {
        if (g.started || g.page !== page || g.op !== op) return false;
        try {
          return g.matches(input);
        } catch (error) {
          g.finish(error);
          throw error;
        }
      });
      try {
        if (gate) gate.started = true;
        if (gate?.mode === "fail") throw Error("模拟读取失败 " + op);
        if (gate?.mode === "before") {
          gate.signal.resolve(input);
          await gate.resume.promise;
          if (!gates.has(gate)) return gate.cancelled;
        }
        // A host command may outlive its page. Cancelling the observer
        // stops delivery, never reverses or repeats a dispatched write.
        call.dispatched = true;
        // Read the fixture clock *after* a delayed request has been released.
        // Production reads the host clock independently under the writer lock.
        const clock =
          (op === "preview_export" || op === "file_export") &&
          input.automatic_day
            ? await page.evaluate(() => new Date().toISOString())
            : undefined;
        let command = execute(op, input, args.ticket, clock, label);
        // As in dispatch, other views learn of committed local settings
        // changes independently of this caller receiving its reply.
        const event =
          op === "reminder_set"
            ? "reminders-changed"
            : ["ai_create", "ai_revoke", "ai_grant"].includes(op)
              ? "access-changed"
              : [
                    "sync_invite",
                    "sync_confirm",
                    "sync_remove",
                    "sync_join",
                    "restore_backup",
                  ].includes(op)
                ? "invitation-changed"
                : null;
        if (event)
          command = command.then(async (result) => {
            await Promise.all(
              page
                .context()
                .pages()
                .filter((p) => calls.has(p))
                .map((p) =>
                  p
                    .evaluate(
                      ([name, origin]) => window.listcoveNotify(name, origin),
                      [event, args.origin],
                    )
                    .catch(() => {}),
                ),
            );
            return result;
          });
        const result = gate
          ? await Promise.race([command, gate.cancelled])
          : await command;
        if (op === "save_task") call.taskId = result?.id;
        if (!gate) return { result };
        if (gate.mode !== "observe") gate.signal.resolve(result);
        if (gate.mode === "hold") {
          await gate.resume.promise;
          if (!gates.has(gate)) return gate.cancelled;
        }
        if (gate.mode === "drop") throw Error("Response lost after dispatch");
        gate.result = result;
        return { result, observe: gate.id };
      } catch (error) {
        call.failed = true;
        gate?.finish(error);
        if (error.refused) return { refused: error.message };
        throw error;
      }
    });
    await page.addInitScript(() => {
      let serial = 0;
      const callbacks = new Map(),
        listeners = new Map();
      const workspace = Promise.withResolvers();
      window.listcoveWorkspaceReady = workspace.promise;
      const unregister = (_, id) => {
        callbacks.delete(listeners.get(id)?.handler);
        listeners.delete(id);
      };
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: unregister,
      };
      window.listcoveNotify = (name = "workspace-changed", payload = null) => {
        let count = 0;
        for (const [id, { event, handler }] of listeners) {
          if (event === name) {
            callbacks.get(handler)({ event, id, payload });
            count++;
          }
        }
        return count;
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (fn) => {
          callbacks.set(++serial, fn);
          return serial;
        },
        unregisterCallback: (id) => callbacks.delete(id),
        async invoke(cmd, args) {
          if (cmd === "plugin:event|listen") {
            listeners.set(++serial, args);
            if (args.event === "workspace-changed") workspace.resolve();
            return serial;
          }
          if (cmd === "plugin:event|unlisten")
            return unregister(args.event, args.eventId);
          const reply = await window.listcoveTestTransport(cmd, args);
          if (cmd !== "dispatch") return reply;
          if (reply.refused) throw { kind: "refused", message: reply.refused };
          // Observe delivery after the browser has run the response handler.
          // Tests still check the corresponding visible result and identity.
          if (reply.observe)
            requestAnimationFrame(() =>
              requestAnimationFrame(() =>
                window.listcoveObserved(reply.observe),
              ),
            );
          return reply.result;
        },
      };
    });
  }

  return {
    attach,
    cancel,
    // Capture only an offset on success. Inspect just this page and this
    // action on failure, even if the same page already created other tasks.
    checkpoint(page) {
      const entries = calls.get(page);
      const start = entries.length;
      return () => entries.slice(start);
    },
    controls: {
      requests: (op, page = primary) =>
        calls
          .get(page)
          .filter((c) => c.op === op)
          .map((c) => c.input),
      notify: async (page = primary, repeat = 1) => {
        await page.evaluate(async (n) => {
          // A reload can finish before the new renderer subscribes. Wait
          // only for its first registration, never retry a notification or
          // hide a missing/duplicate handler after startup.
          await window.listcoveWorkspaceReady;
          for (let i = 0; i < n; i++) {
            const count = window.listcoveNotify();
            if (count !== 1)
              throw Error(`Expected one workspace listener, found ${count}`);
          }
        }, repeat);
      },
      holdNextReply: (...args) => next("hold", ...args),
      holdNextRequest: (...args) => next("before", ...args),
      observeReply: (...args) => next("observe", ...args).received,
      dropNextReply: (...args) => next("drop", ...args).received,
      failNextRead: (...args) => {
        next("fail", ...args);
      },
    },
  };
}
