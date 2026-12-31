import { createContext, useContext } from "react";
import { labelOf, type Category, type Lang, type WorkspaceMeta } from "./model";

// Compute ambiguity across the whole live directory, before filtering, searching
// or limiting the menu. No display string is ever used as an ID or saved name.
// The browser can render distinct whitespace or Unicode encodings alike.
export const visibleKey = (label: string) =>
  label.normalize("NFC").replace(/\s+/gu, " ").trim();
// Only category comparisons ignore these two verified zero-width lookalikes.
// Search, local drafts and conflict hints must agree with the host's keys.
export const categoryKey = (text: string) =>
  visibleKey(text.replace(/[\u200b\u2060]/gu, ""));
export const categorySearchKey = (text: string) =>
  categoryKey(text).toLocaleLowerCase();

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

export function identityCodes(ids: readonly string[]) {
  const short = ids.map((id) => id.slice(-8));
  const ambiguous = collisions(short);
  return short.map((code, i) => "#" + (ambiguous.has(code) ? ids[i] : code));
}

// Supplemental text for otherwise identical rows. Derive it from the
// displayed snapshot, never a row index, and never use it to dispatch an edit.
export function rowHints<T extends { id: string }>(
  rows: readonly T[],
  label: (row: T) => string,
  describe: (row: T) => string = () => "",
) {
  const byLabel = new Map<string, T[]>();
  const hints = new Map<string, string>();
  for (const row of rows) {
    const key = visibleKey(label(row));
    const group = byLabel.get(key);
    if (group) group.push(row);
    else byLabel.set(key, [row]);
  }
  const captions = new Map<string, string[]>();
  for (const [title, group] of byLabel) {
    if (group.length < 2) continue;
    const labels = group.map(describe);
    const repeated = collisions(labels);
    const codes = identityCodes(group.map((row) => row.id));
    group.forEach(({ id }, i) => {
      const detail = labels[i];
      const hint = repeated.has(visibleKey(detail))
        ? [detail, codes[i]].filter(Boolean).join(" · ")
        : detail;
      hints.set(id, hint);
      const caption = title + " · " + visibleKey(hint);
      const matches = captions.get(caption);
      if (matches) matches.push(id);
      else captions.set(caption, [id]);
    });
  }
  // A literal title can equal another row's title plus its generated hint.
  // Reserve both kinds before resolving ties, regardless of display order.
  let used: Set<string> | undefined;
  for (const [caption, ids] of captions) {
    if (ids.length === 1 && !byLabel.has(caption)) continue;
    used ??= new Set([...byLabel.keys(), ...captions.keys()]);
    for (const id of ids) {
      const suffix = withId(id, caption, used).slice(caption.length);
      hints.set(id, hints.get(id)! + suffix);
    }
  }
  return hints;
}

function withId(
  id: string,
  label: string,
  used: Set<string>,
  key = visibleKey,
) {
  const short = id.replace(/^draft-/, "").slice(0, 8);
  let name = label + " · " + short;
  if (used.has(key(name))) name = label + " · " + id;
  while (used.has(key(name))) name += "·";
  used.add(key(name));
  return name;
}

export type CategoryEvidence = { name: string; label: string };

// Keep the same displayed and original names available to the UI and the
// command builder. The host computes live overrides on the full directory.
function liveChoices(items: Category[], overrides?: Record<string, string>) {
  const labels = new Map<string, string>();
  const names = new Map<string, string>();
  for (const { id, name, deleted } of items) {
    if (deleted) continue;
    labels.set(id, overrides?.[id] ?? name);
    names.set(id, name);
  }
  const evidence = (id: string): CategoryEvidence | undefined => {
    const name = names.get(id),
      label = labels.get(id);
    return name !== undefined && label !== undefined
      ? { name, label }
      : undefined;
  };
  return { labels, evidence };
}

// Only an editor knows about local drafts. Keep their temporary labels out
// of live tag evidence, including when a draft equals an existing short code.
export function editorTagLabels(
  choices: Category[],
  live: ReadonlyMap<string, string>,
) {
  return editorLabels(
    new Map(choices.map((item) => [item.id, live.get(item.id) ?? item.name])),
  );
}

// Only listChoices includes drafts. Field recovery must use the same
// resolved lists and labels as the editor, without offering draft targets.
export type EditorLists = {
  detailAhead: boolean;
  lists: Category[];
  listChoices: Category[];
  listLabels: ReadonlyMap<string, string>;
};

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
  return editorLabels(
    labels,
    current,
    lang === "en" ? "Unassigned" : "未归属清单",
  );
}

function editorLabels(
  labels: Map<string, string>,
  current?: string,
  reserved?: string,
) {
  const used = new Set(Array.from(labels.values(), categoryKey));
  const seen = new Set(reserved ? [reserved] : []);
  if (current && labels.has(current))
    seen.add(categoryKey(labels.get(current)!));
  for (const [id, label] of labels) {
    if (id === current) continue;
    const key = categoryKey(label);
    if (seen.has(key)) labels.set(id, withId(id, label, used, categoryKey));
    else seen.add(key);
  }
  return labels;
}

type ListRef = Pick<Category, "name" | "qualifiers">;
export function listEvidence(
  lang: Lang,
  entries: [string, ListRef | null | undefined][],
  observedAt?: string,
  group?: { id: string; name?: string; label?: string },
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
  return JSON.stringify([
    list.name,
    qualifier?.label,
    ...(qualifier?.group_id === undefined ? [] : [qualifier.group_id]),
  ]);
}

export function listLabel(
  list: Pick<Category, "id" | "name" | "qualifiers">,
  lang: Lang,
) {
  return list.qualifiers?.[lang]?.label ?? labelOf(list, lang);
}
export function categoryLabels(data: WorkspaceMeta | null, lang: Lang) {
  const { labels: groups, evidence: groupEvidence } = liveChoices(
    data?.groups ?? [],
    data?.category_labels?.groups[lang],
  );
  const { labels: tags, evidence: tagEvidence } = liveChoices(
    data?.tags ?? [],
    data?.category_labels?.tags,
  );
  const groupTargets = new Map(
    Array.from(groups.keys(), (id) => [id, JSON.stringify(groupEvidence(id))]),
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
      groupId ? { id: groupId, ...groupEvidence(groupId) } : undefined,
    );
  return {
    groups,
    groupTargets,
    groupEvidence,
    lang,
    lists,
    targets,
    forLists,
    identity: (list: ListRef) => listIdentity(list, lang),
    review: (id: string) => ({
      expected_list_name: active.get(id)?.name ?? null,
      ...forLists([id]),
    }),
    tags,
    tagEvidence,
  };
}

export const CategoryLabels = createContext(categoryLabels(null, "en"));
export const useCategoryLabels = () => useContext(CategoryLabels);
