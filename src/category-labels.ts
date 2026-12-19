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

export function choiceLabels(
  items: Category[],
  lang: Lang,
  groups?: ReadonlyMap<string, string>,
  reserved?: string,
) {
  const labels = new Map<string, string>();
  for (const item of items) {
    if (!item.deleted) labels.set(item.id, labelOf(item, lang));
  }
  let duplicates = collisions(labels.values());
  if (reserved) duplicates.add(reserved);
  if (!duplicates.size) return labels;
  if (groups) {
    for (const item of items) {
      const name = labels.get(item.id);
      if (!name || !duplicates.has(visibleKey(name))) continue;
      const group = item.group_id && groups.get(item.group_id);
      labels.set(
        item.id,
        (group || (lang === "en" ? "Ungrouped" : "无分组")) + " / " + name,
      );
    }
    // A user may have given a unique list the same name as a generated path.
    duplicates = collisions(labels.values());
  }
  const used = new Set(Array.from(labels.values(), visibleKey));
  for (const [id, label] of labels) {
    if (!duplicates.has(visibleKey(label))) continue;
    const short = id.replace(/^draft-/, "").slice(0, 8);
    let name = label + " · " + short;
    if (used.has(visibleKey(name))) name = label + " · " + id;
    while (used.has(visibleKey(name))) name += "·";
    labels.set(id, name);
    used.add(visibleKey(name));
  }
  return labels;
}

export function categoryLabels(data: WorkspaceMeta | null, lang: Lang) {
  const groups = choiceLabels(
    data?.groups ?? [],
    lang,
    undefined,
    lang === "en" ? "Ungrouped" : "无分组",
  );
  return {
    groups,
    lists: choiceLabels(data?.lists ?? [], lang, groups),
    tags: choiceLabels(data?.tags ?? [], lang),
  };
}

export const CategoryLabels = createContext(categoryLabels(null, "en"));
export const useCategoryLabels = () => useContext(CategoryLabels);
