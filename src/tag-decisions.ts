import { useMemo, useState } from "react";
import type { CategoryEvidence } from "./category-labels";
import type { Category } from "./model";

type Observed = ReadonlyMap<string, CategoryEvidence | null>;
type Lookup = (id: string) => CategoryEvidence | undefined;

// An unchecked tag can be the object of a pending removal. Capture both
// directions when the picker commits, including edits made during replay.
export function useTagDecisions(
  original: string[],
  selected: string[],
  drafts: Category[],
  lookup: Lookup,
) {
  const [observed, setObserved] = useState<Observed>(new Map());
  const delta = useMemo(() => {
    const saved = new Set(original);
    const checked = new Set(selected);
    const local = new Set(drafts.map(({ id }) => id));
    const add_tags = selected.filter((id) => !saved.has(id) && !local.has(id));
    const remove_tags = original.filter((id) => !checked.has(id));
    return { add_tags, remove_tags };
  }, [original, selected, drafts]);

  const decision = useMemo(() => {
    const stale = new Set<string>();
    const proof: [string, CategoryEvidence][] = [];
    const intent: string[] = [];
    // Each refresh checks the changed associations only. An unrelated
    // rename must not prevent a note or a change to a different tag.
    for (const id of [...delta.add_tags, ...delta.remove_tags]) {
      const then = observed.get(id),
        now = lookup(id);
      if (!then || !now || then.name !== now.name || then.label !== now.label)
        stale.add(id);
      else proof.push([id, then]);
      intent.push(id, now?.name ?? "", now?.label ?? "");
    }
    return {
      stale,
      intent,
      evidence: proof.length
        ? { expected_tags: Object.fromEntries(proof) }
        : {},
    };
  }, [delta, observed, lookup]);
  const { stale } = decision;
  // Once observed, a change and reversal still requires another choice.
  if ([...stale].some((id) => observed.get(id) !== null)) {
    const updated = new Map(observed);
    for (const id of stale) updated.set(id, null);
    setObserved(updated);
  }

  function choose(next: string[]) {
    const was = new Set(selected),
      now = new Set(next);
    const updated = new Map(observed);
    for (const id of new Set([...was, ...now])) {
      if (was.has(id) === now.has(id)) continue;
      const current = lookup(id);
      if (current) updated.set(id, current);
      else updated.delete(id);
    }
    setObserved(updated);
  }
  function revert() {
    const next = selected.filter((id) => !stale.has(id));
    for (const id of original) if (stale.has(id)) next.push(id);
    choose(next);
    return next;
  }
  return {
    ...decision,
    delta,
    choose,
    revert,
    reset: () => setObserved(new Map()),
  };
}
