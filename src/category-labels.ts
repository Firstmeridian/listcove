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

// Keep literal values distinct from placeholders and separators in a
// compact summary. Quoting a literal quote too keeps this reversible.
export function categoryCaption(name: string, joined = true, empty?: string) {
  return /["\\]/.test(name) ||
    (joined && /[,、]| \+\d+$/.test(name)) ||
    (empty && categoryKey(name) === categoryKey(empty))
    ? JSON.stringify(name)
    : name;
}

// Single and repeated spaces collapse in a label. Composed and decomposed
// characters can render identically too. Never use a display hint as
// the value to resolve.
export function conflictNames(
  values: readonly (string | null)[],
  t: (zh: string, en: string) => string,
  normalize = categoryKey,
  characterDetails?: Map<string, string>,
) {
  const groups = new Map<string, string[]>();
  for (const value of values) {
    if (value === null) continue;
    const key = normalize(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  const used = new Set(groups.keys());
  const labels = new Map<string, string>();
  for (const values of groups.values()) {
    if (values.length < 2) continue;
    const rows = values.sort().map((value) => Array.from(value));
    // Each pair of neighbours in lexical order contributes its first
    // differing position. These positions separate every distinct pair,
    // including candidates that share the first difference in a larger set.
    const splits = new Set<number>();
    for (let i = 1; i < rows.length; i++) {
      const left = rows[i - 1],
        right = rows[i];
      let at = 0;
      while (at < left.length && left[at] === right[at]) at++;
      splits.add(at);
    }
    const positions = [...splits].sort((a, b) => a - b);
    const index = positions[0];
    // A shorter run of spaces ends on an ordinary letter. Show the run,
    // not the code point of the letter after it.
    let start = index;
    while (start > 0 && rows[0][start - 1] === " ") start--;
    const spaces = rows.some((row) => row[index] === " ");
    const invisible = rows.some((row) => /[\u200b\u2060]/u.test(row[index]));
    const canonical = values[0].normalize("NFC");
    const composed = values.every(
      (value) => value.normalize("NFC") === canonical,
    );
    const hints = rows.map((row) => {
      if (spaces) {
        let end = start;
        while (row[end] === " ") end++;
        const n = end - start;
        return t(
          `第 ${start + 1} 位起 ${n} 个空格`,
          `${n} ${n === 1 ? "space" : "spaces"} at position ${start + 1}`,
        );
      }
      if (invisible) {
        const mark = row[index];
        if (mark !== "\u200b" && mark !== "\u2060")
          return t("此处无隐形字符", "No invisible character here");
        const n = row.reduce((total, c) => total + Number(c === mark), 0);
        return mark === "\u200b"
          ? t(
              `含 ${n} 个零宽空格`,
              n === 1
                ? "Contains a zero-width space"
                : `Contains ${n} zero-width spaces`,
            )
          : t(
              `含 ${n} 个不可见连接符`,
              n === 1 ? "Contains a word joiner" : `Contains ${n} word joiners`,
            );
      }
      if (composed)
        return /\p{M}/u.test(row[index + 1])
          ? t("组合字符", "Combining sequence")
          : t("单个字符", "Single character");
      return "";
    });
    const ambiguous = collisions(hints);
    values.forEach((value, i) => {
      const parts = [];
      for (const position of positions) {
        if (position > rows[i].length) break;
        const symbol = rows[i][position];
        const code =
          symbol === undefined
            ? t("末尾", "end")
            : symbol === " "
              ? t("空格", "space")
              : "U+" +
                symbol
                  .codePointAt(0)!
                  .toString(16)
                  .toUpperCase()
                  .padStart(4, "0");
        parts.push(
          t(
            `第 ${position + 1} 位 ${code}`,
            `Position ${position + 1} · ${code}`,
          ),
        );
      }
      const detail = parts.join(" · ");
      const hint = hints[i];
      const exact = !hint || ambiguous.has(hint) || !characterDetails;
      const base = [value, hint, exact && detail].filter(Boolean).join(" · ");
      let label = base;
      for (let n = 2; used.has(normalize(label)); n++) label = base + " · " + n;
      labels.set(value, label);
      used.add(normalize(label));
      characterDetails?.set(label, exact ? "" : detail);
    });
  }
  return labels;
}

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
  requiredCodes?: ReadonlyMap<string, string>,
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
    // A conflict needs a code even without a namesake. Include it in
    // the same collision pass as generated hints and literal row titles.
    if (group.length < 2 && !requiredCodes?.has(group[0].id)) continue;
    const labels = group.map(describe);
    const repeated = collisions(labels);
    const codes =
      requiredCodes && group.every(({ id }) => requiredCodes.has(id))
        ? []
        : identityCodes(group.map((row) => row.id));
    group.forEach(({ id }, i) => {
      const detail = labels[i];
      const hint =
        requiredCodes?.get(id) ??
        (repeated.has(visibleKey(detail))
          ? [detail, codes[i]].filter(Boolean).join(" · ")
          : detail);
      hints.set(id, hint);
      // Divergent step names have only a code, no common title.
      const caption = [title, visibleKey(hint)].filter(Boolean).join(" · ");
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
  if (used.has(key(name))) {
    // A literal can even include the full ID. Use a visible, readable
    // number instead of relying on extra trailing punctuation.
    const full = label + " · " + id;
    name = full;
    for (let n = 2; used.has(key(name)); n++) name = full + " · " + n;
  }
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
  const groupLabels = data?.category_labels?.groups;
  const { labels: groups, evidence: groupEvidence } = liveChoices(
    data?.groups ?? [],
    groupLabels?.[lang],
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
    groupLabel: (id: string, language: Lang) =>
      groupLabels?.[language]?.[id] ?? groupEvidence(id)?.name,
    lang,
    lists,
    targets,
    groupForList: (id: string) => active.get(id)?.group_id,
    listSource: (id: string) => active.get(id),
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
