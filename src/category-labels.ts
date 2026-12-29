import { createContext, useContext } from "react";
import { labelOf, type Category, type Lang, type WorkspaceMeta } from "./model";

// Compute ambiguity across the whole live directory, before filtering, searching
// or limiting the menu. No display string is ever used as an ID or saved name.
// The browser can render distinct whitespace or Unicode encodings alike.
const visibleKey = (label: string) =>
  label.normalize("NFC").replace(/\s+/gu, " ").trim();
function collisions(values: Iterable<string>) {
  const seen = new Set<string>(),
    repeated = new Set<string>();
  for (const value of values) {
    const key = visibleKey(value);
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return repeated;
}

function withId(id: string, label: string, used: Set<string>) {
  const short = id.replace(/^draft-/, "").slice(0, 8);
  let name = label + " · " + short;
  if (used.has(visibleKey(name))) name = label + " · " + id;
  while (used.has(visibleKey(name))) name += "·";
  used.add(visibleKey(name));
  return name;
}

// Groups and tags only. Live list paths always come from the host.
export function choiceLabels(items: Category[], lang: Lang, reserved?: string) {
  const labels = new Map<string, string>();
  for (const item of items) {
    if (!item.deleted) labels.set(item.id, labelOf(item, lang));
  }
  const duplicates = collisions(labels.values());
  if (reserved) duplicates.add(reserved);
  if (!duplicates.size) return labels;
  const used = new Set(Array.from(labels.values(), visibleKey));
  for (const [id, label] of labels) {
    if (duplicates.has(visibleKey(label)))
      labels.set(id, withId(id, label, used));
  }
  return labels;
}

// A detail may be newer than the directory, and a draft isn't part of
// either. Keep the task's observed label, then live choices before drafts.
// Disambiguate collisions locally without inventing a new group dependency.
export function editorListLabels(
  choices: Category[],
  lang: Lang,
  current?: string,
) {
  const labels = new Map(
    choices.map((item) => [item.id, listLabel(item, lang)]),
  );
  const used = new Set(Array.from(labels.values(), visibleKey));
  const seen = new Set([lang === "en" ? "Unassigned" : "未归属清单"]);
  if (current && labels.has(current))
    seen.add(visibleKey(labels.get(current)!));
  for (const [id, label] of labels) {
    if (id === current) continue;
    const key = visibleKey(label);
    if (seen.has(key)) labels.set(id, withId(id, label, used));
    else seen.add(key);
  }
  return labels;
}

type ListRef = Pick<Category, "name" | "qualifiers">;
export function listEvidence(
  lang: Lang,
  entries: [string, ListRef | null | undefined][],
  observedAt?: string,
  group?: { id: string; label?: string },
) {
  if (!entries.length && !group) return {};
  const items = Object.fromEntries(
    entries.map(([id, list]) => [
      id,
      list
        ? {
            name: list.name,
            ...(list.qualifiers?.[lang] && {
              qualifier: list.qualifiers[lang],
            }),
          }
        : null,
    ]),
  );
  return {
    expected_lists: {
      lang,
      items,
      ...(group && { group }),
      ...(observedAt && { observed_at: observedAt }),
    },
  };
}
export function listIdentity(list: ListRef, lang: Lang) {
  const qualifier = list.qualifiers?.[lang];
  return JSON.stringify([list.name, qualifier?.label, qualifier?.group_id]);
}

export function listLabel(
  list: Pick<Category, "id" | "name" | "qualifiers">,
  lang: Lang,
) {
  return list.qualifiers?.[lang]?.label ?? labelOf(list, lang);
}
export function categoryLabels(data: WorkspaceMeta | null, lang: Lang) {
  const groups = choiceLabels(
    data?.groups ?? [],
    lang,
    lang === "en" ? "Ungrouped" : "无分组",
  );
  const active = new Map<string, Category>();
  const lists = new Map<string, string>();
  const targets = new Map<string, string>();
  for (const list of data?.lists ?? []) {
    if (list.deleted) continue;
    active.set(list.id, list);
    const label = listLabel(list, lang);
    lists.set(list.id, label);
    targets.set(list.id, listIdentity(list, lang));
  }
  const forLists = (ids: string[], groupId?: string | null) =>
    listEvidence(
      lang,
      ids.map((id) => [id, active.get(id)]),
      undefined,
      groupId ? { id: groupId, label: groups.get(groupId) } : undefined,
    );
  return {
    groups,
    lists,
    targets,
    forLists,
    identity: (list: ListRef) => listIdentity(list, lang),
    review: (id: string) => ({
      expected_list_name: active.get(id)?.name ?? null,
      ...forLists([id]),
    }),
    tags: choiceLabels(data?.tags ?? [], lang),
  };
}

export const CategoryLabels = createContext(categoryLabels(null, "en"));
export const useCategoryLabels = () => useContext(CategoryLabels);
