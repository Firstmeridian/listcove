import { test, expect, jump } from "./fixture.mjs";
import { useEnglish } from "./input-refresh.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });

for (const en of [false, true]) {
  for (const list of [true, false]) {
    const restriction = list
      ? en
        ? "All lists"
        : "全部清单"
      : en
        ? "Any tag"
        : "不限标签";
    const label = list
      ? en
        ? "Filter lists"
        : "清单筛选"
      : en
        ? "Filter tags"
        : "标签筛选";
    test(`${label} · 同名无限制与逗号拼接的单选、多选均可核对`, async ({
      app,
    }) => {
      const { page, call } = app;
      const titles = [restriction, "Foo", "Bar", "Foo, Bar", "Bar, Foo"];
      const inputs = [];
      for (const name of titles) {
        const category = await call(list ? "create_list" : "create_tag", {
          name,
        });
        inputs.push({
          title: "Task " + inputs.length,
          ...(list ? { list_id: category.id } : { tag_ids: [category.id] }),
        });
      }
      const { tasks } = await call("create_tasks", { tasks: inputs });
      if (en) await useEnglish(page);
      await page.reload();
      await button(page, en ? "Filters" : "筛选").click();
      const panel = page.locator(".filters");
      const trigger = button(panel, label);
      const select = async (...names) => {
        await trigger.click();
        await button(panel, restriction).click();
        for (const name of names)
          await panel.getByRole("checkbox", { name, exact: true }).check();
        const order = await panel
          .locator("label:has(input:checked[type=checkbox])")
          .allInnerTexts();
        await page.keyboard.press("Escape");
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        const matching = names.length
          ? names.map((name) => tasks[titles.indexOf(name)])
          : tasks;
        await expect(page.locator(".task-content")).toHaveCount(
          matching.length,
        );
        for (const task of matching)
          await expect(page.locator("#task-entry-" + task.id)).toBeVisible();
        await expect(trigger).toHaveAccessibleName(label);
        const prefix = names.length
          ? en
            ? `${names.length} selected · `
            : `已选 ${names.length} 项 · `
          : "";
        const active = names.length ? prefix + order.join(", ") : restriction;
        const caption =
          order.length === 3
            ? prefix + order.slice(0, 2).join(", ") + " +1"
            : active;
        expect.soft(await trigger.innerText()).toBe(caption);
        expect
          .soft(await trigger.locator("span").getAttribute("title"))
          .toBe(active);
        expect
          .soft(await trigger.getAttribute("aria-description"))
          .toBe(active);
        return order;
      };
      await select();
      await select(restriction);
      const multi = await select("Foo", "Bar");
      await select(multi.join(", "));
      await select("Foo", "Bar", restriction);
      await page.setViewportSize({ width: 340, height: 360 });
      // Wait for the renderer to replace the wide sidebar with the drawer.
      await expect(
        button(page, en ? "Open navigation" : "打开导航"),
      ).toBeVisible();
      await expect(trigger).toBeVisible();
      const bbox = await trigger.evaluate((node) => {
        const text = node.querySelector("span");
        const rect = node.getBoundingClientRect();
        const value = text.getBoundingClientRect();
        const marker = document.createRange();
        marker.setStart(text.firstChild, 0);
        marker.setEnd(
          text.firstChild,
          Math.max(0, text.textContent.indexOf(" · ")),
        );
        const count = marker.getBoundingClientRect();
        return {
          button: [rect.left, rect.right, node.clientWidth, node.scrollWidth],
          span: [value.left, value.right, text.clientWidth, text.scrollWidth],
          count: [count.left, count.right],
          view: innerWidth,
        };
      });
      test
        .info()
        .annotations.push({ type: "340px", description: JSON.stringify(bbox) });
      expect.soft(bbox.button[0]).toBeGreaterThanOrEqual(0);
      expect.soft(bbox.button[1]).toBeLessThanOrEqual(bbox.view);
      expect.soft(bbox.button[3]).toBeLessThanOrEqual(bbox.button[2]);
      expect.soft(bbox.count[1]).toBeGreaterThan(bbox.count[0]);
      expect.soft(bbox.count[1]).toBeLessThanOrEqual(bbox.span[1]);
      await select();
      await page.setViewportSize({ width: 1040, height: 760 });
      await expect(page.locator("aside.sidebar")).toBeVisible();
      await select(restriction);
      await expect
        .soft(trigger)
        .toHaveAccessibleDescription(
          en ? `1 selected · ${restriction}` : `已选 1 项 · ${restriction}`,
        );
      await jump(page, "stats");
      await page
        .getByRole("combobox", { name: en ? "Statistics scope" : "统计范围" })
        .selectOption("true");
      await expect(page.locator(".metric strong").first()).toHaveText("1");
      expect(
        app.requests("stats").at(-1)[list ? "list_ids" : "tag_ids"],
      ).toEqual(list ? [inputs[0].list_id] : inputs[0].tag_ids);
    });
  }
}

for (const kind of ["list", "tag"])
  test("等量多选仍按单个名称分界 · " + kind, async ({ app }) => {
    const p = app.page,
      list = kind === "list",
      en = !list;
    const { call } = app;
    const word = en ? "a" : "甲";
    const restriction = en ? "Any tag" : "全部清单";
    const names = [1, 2, 3, 4, 5]
      .map((n) => Array(n).fill(word).join(", "))
      .concat(restriction);
    const items = [],
      inputs = [];
    for (let i = 0; i < names.length; i++) {
      const item = await call("create_" + kind, { name: names[i] });
      items.push(item);
      inputs.push({
        title: "Distinct-" + i,
        ...(list ? { list_id: item.id } : { tag_ids: [item.id] }),
      });
    }
    const { tasks } = await call("create_tasks", { tasks: inputs });
    if (en) await useEnglish(p);
    await p.reload();
    await button(p, en ? "Filters" : "筛选").click();
    const panel = p.locator(".filters"),
      trigger = button(panel, en ? "Filter tags" : "清单筛选");
    async function read(indices) {
      await trigger.press("Enter");
      await button(panel, restriction).click();
      for (const i of indices)
        await panel
          .getByRole("checkbox", { name: names[i], exact: true })
          .press("Space");
      await p.keyboard.press("Escape");
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      const match = (indices.length ? indices : [0, 1, 2, 3, 4, 5])
        .map((i) => tasks[i].id)
        .sort();
      await expect(p.locator(".tasks")).toHaveAttribute("aria-busy", "false");
      const visible = () =>
        p
          .locator(".task-content")
          .evaluateAll((rows) =>
            rows.map((n) => n.id.replace("task-entry-", "")).sort(),
          );
      await expect.poll(visible).toEqual(match);
      const state = await trigger.evaluate((n) => ({
        caption: n.innerText,
        alt: n.getAttribute("aria-description"),
        title: n.querySelector("span")?.title,
        aria: n.getAttribute("aria-label"),
        clip:
          n.querySelector("span")?.scrollWidth >
          n.querySelector("span")?.clientWidth,
      }));
      const query = app.requests("search_tasks").at(-1),
        ids = (list ? query.list_ids : query.tag_ids) ?? [];
      expect([...ids].sort()).toEqual(indices.map((i) => items[i].id).sort());
      return { ...state, match };
    }
    const all = await read([]),
      same = await read([5]),
      single = await read([4]),
      a = await read([0, 3]),
      c = await read([2, 1]);
    await app.restart();
    await expect(p.locator(".tasks")).toHaveAttribute("aria-busy", "false");
    const persisted = await p
      .locator(".task-content")
      .evaluateAll((rows) =>
        rows.map((n) => n.id.replace("task-entry-", "")).sort(),
      );

    expect(persisted).toEqual(c.match);
    expect(a.match).not.toEqual(c.match);
    expect.soft(same.caption).not.toBe(all.caption);
    expect.soft(a.caption).not.toBe(single.caption);
    expect.soft(a.caption).not.toBe(c.caption);
    expect.soft(a.alt).not.toBe(c.alt);
    expect.soft(a.title).not.toBe(c.title);
  });
