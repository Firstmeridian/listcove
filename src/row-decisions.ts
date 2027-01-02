import { identityCodes, visibleKey } from "./category-labels";
import { dueDay, type Task } from "./model";

type Schedule = {
  planned_date: string | null;
  due_day: string | null;
  due_minute: string | null;
};
type Row = {
  task: Task;
  schedule: Schedule;
  // null explicitly means that the topic alone identifies this row.
  identity: Schedule | { code: string } | null;
};

export type RowIdentity = Row["identity"];

// Display, activation and reviewed reorder consume the same projection. Only
// compare visible fields: punctuation joining two fields is never user input.
export function describeRows(tasks: readonly Task[]) {
  const topics = new Map<string, Row[]>();
  const rows = tasks.map((task) => {
    const key = JSON.stringify([
      task.unassigned ? null : task.list_id,
      visibleKey(task.title),
    ]);
    const row: Row = {
      task,
      schedule: {
        planned_date: task.planned_date,
        due_day: dueDay(task),
        due_minute: task.due_minute ?? null,
      },
      identity: null,
    };
    const group = topics.get(key);
    if (group) group.push(row);
    else topics.set(key, [row]);
    return row;
  });
  for (const group of topics.values()) {
    if (group.length === 1) continue;
    const dates = new Map<string, Row[]>();
    for (const row of group) {
      const key = JSON.stringify(row.schedule);
      const peers = dates.get(key);
      if (peers) peers.push(row);
      else dates.set(key, [row]);
    }
    for (const peers of dates.values()) {
      if (peers.length === 1) peers[0].identity = peers[0].schedule;
      else {
        const codes = identityCodes(peers.map(({ task }) => task.id));
        peers.forEach((row, index) => {
          row.identity = { code: codes[index] };
        });
      }
    }
  }

  // A snapshot can render many times and has two buttons per row. Materialize
  // the complete, ordered ID key only for a live gesture, once per snapshot.
  let order: string | undefined;
  return {
    rows,
    orderKey: () => (order ??= JSON.stringify(tasks.map((task) => task.id))),
  };
}

export function endpoint(row: Row | undefined) {
  return row && JSON.stringify([row.task.id, row.task.title, row.identity]);
}
