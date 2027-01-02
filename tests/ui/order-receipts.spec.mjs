import { test, expect, jump } from "./fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const titles = (page) =>
  page.locator(".tasks[aria-busy=false] .task-content strong");

for (const defect of [
  "方式相反",
  "次序相反",
  "缺少成员",
  "尾项重复",
  "真实隐藏项",
]) {
  test("排序回执应与用户决定一致 · " + defect, async ({ app }) => {
    const { page, call } = app;
    const list_id = "inbox";
    const { tasks } = await call("create_tasks", {
      tasks: ["A", "B", "C"].map((title) => ({ title })),
    });
    const [a, b, c] = tasks.map((t) => t.id);
    await call("reorder", { list_id, order: [a, c, b] });
    await call("delete_task", { id: c });
    await page.reload();
    await jump(page, "list/inbox");
    await expect(titles(page)).toHaveText(["A", "B"]);
    const sort = defect === "方式相反";
    const op = sort ? "save_view" : "reorder";
    const actual = app.observeReply(op);
    if (defect !== "真实隐藏项") {
      // Mutate only the response after a real commit. ID and version
      // remain authentic, so a generic receipt check would accept it.
      await page.evaluate(
        ({ defect, op }) => {
          const send = window.listcoveTestTransport;
          window.listcoveTestTransport = async (cmd, args) => {
            const reply = await send(cmd, args);
            if (cmd === "dispatch" && args.op === op) {
              window.listcoveTestTransport = send;
              const item = reply.result;
              if (defect === "方式相反") item.sort = "manual";
              if (defect === "次序相反")
                [item.order[0], item.order[1]] = [item.order[1], item.order[0]];
              if (defect === "缺少成员") item.order.length = 1;
              if (defect === "尾项重复") item.order.push(item.order[0]);
            }
            return reply;
          };
        },
        { defect, op },
      );
    }
    if (sort) {
      await page.getByLabel("排序方式").selectOption("due");
      await button(page, "保存排序").click();
    } else await button(page, "下移 A").click();
    const receipt = await actual;
    expect(receipt.id).toBe(list_id);
    expect(receipt.version).toBeTruthy();
    if (sort) expect(receipt.sort).toBe("due");
    else {
      expect(receipt.order).toEqual([b, a, c]);
      expect(app.requests(op)[0].order).toEqual([b, a]);
    }
    const review = button(page, "已核对当前状态");
    if (defect !== "真实隐藏项") {
      await expect(review).toBeVisible();
      await expect(page.getByRole("alert")).toContainText(
        sort ? "收集箱 · 按截止日期" : "收集箱 · 手动排序",
      );
      expect(app.requests("retire_action")).toHaveLength(1);
      await expect(page.locator(".tasks")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await button(page, "保存排序").click();
      expect(app.requests("save_view")).toHaveLength(sort ? 1 : 0);
      await review.click();
    } else {
      await expect(titles(page)).toHaveText(["B", "A"]);
      await expect(review).toHaveCount(0);
      expect(app.requests("retire_action")).toHaveLength(0);
    }
    // A later independent change must be possible. The hidden task is
    // still in the shared order when it returns after restart.
    const next = app.observeReply("save_view");
    await page.getByLabel("排序方式").selectOption("manual");
    await button(page, "保存排序").click();
    expect((await next).sort).toBe("manual");
    await expect(review).toHaveCount(0);
    expect(app.requests(op)).toHaveLength(sort ? 2 : 1);
    await call("restore_task", { id: c });
    await app.restart();
    const saved = (await call("workspace_meta")).views.find(
      (v) => v.id === list_id,
    );
    expect(saved.sort).toBe("manual");
    expect(saved.order).toEqual(sort ? [a, c, b] : [b, a, c]);
    await jump(page, "list/inbox");
    await expect(titles(page)).toHaveText(
      sort ? ["A", "C", "B"] : ["B", "A", "C"],
    );
  });
}
