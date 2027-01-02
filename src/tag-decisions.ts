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
  recovered?: Record<string, CategoryEvidence>,
) {
  const [observed, setObserved] = useState<Observed>(
    () => new Map(Object.entries(recovered ?? {})),
  );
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
    // A reversal can temporarily match the pre-save projection. After
    // replay it may be a delta against the receipt. Retire changed choices
    // even while dormant, but reject only active changes to associations.
    const active = new Set([...delta.add_tags, ...delta.remove_tags]);
    let retired: Map<string, CategoryEvidence | null> | undefined;
    for (const id of new Set([...active, ...observed.keys()])) {
      const then = observed.get(id);
      const writing = active.has(id);
      if (!writing && !then) continue;
      const now = lookup(id);
      if (!then || !now || then.name !== now.name || then.label !== now.label) {
        if (writing) stale.add(id);
        if (then) (retired ??= new Map(observed)).set(id, null);
      } else if (writing) proof.push([id, then]);
      if (writing) intent.push(id, now?.name ?? "", now?.label ?? "");
    }
    return {
      stale,
      retired,
      intent,
      evidence: proof.length
        ? { expected_tags: Object.fromEntries(proof) }
        : {},
    };
  }, [delta, observed, lookup]);
  const { stale, retired } = decision;
  if (retired) setObserved(retired);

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
