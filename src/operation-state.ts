import { createContext, useContext, useSyncExternalStore } from "react";
import { Unconfirmed, type ReloadCheck } from "./checked-action";

export type PendingExtra = "edit" | "close" | "copy" | null;
type Observation = { result: Unconfirmed; field?: string };
export type Verification = Observation & {
  also?: Observation[];
  phase: "retiring" | "failed" | "reading";
};

type State = { pending?: PendingExtra; uncertain?: Verification };
const idle: State = {};

// A dialog or settings tab can disappear without ending a write. Keep
// only live operations in this window. Paths, file bodies and text drafts
// stay with their own editors. A new writer gets a new store.
export const taskOperation = (workspace: string, id?: string) =>
  JSON.stringify([workspace, id]);

export class Operations {
  private states = new Map<string, State>();
  constructor(writer?: string, checks: ReloadCheck[] = []) {
    for (const check of checks) {
      const {
        expected_workspace_id,
        expected_writer_id,
        id,
        action,
        field,
        ticket,
      } = check;
      if (writer !== expected_writer_id) continue;
      const result = new Unconfirmed(
        action,
        { expected_workspace_id, expected_writer_id, id },
        ticket,
      );
      const key = taskOperation(expected_workspace_id, id);
      const previous = this.get(key).uncertain;
      if (previous) {
        // A missing acknowledgement may coexist with another result on
        // the same task. Never let hash iteration order decide what to show.
        (previous.also ??= []).push({ result, field: field ?? undefined });
      } else
        this.states.set(key, {
          uncertain: { result, field: field ?? undefined, phase: "reading" },
        });
    }
  }
  private revision = 0;
  version = () => this.revision;
  unresolved(workspace: string) {
    const ids = [];
    for (const [key, { uncertain }] of this.states) {
      const id = uncertain?.result.id;
      if (id && key === taskOperation(workspace, id)) ids.push(id);
    }
    return ids;
  }
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  get = (key: string) => this.states.get(key) ?? idle;
  update(key: string, patch: State) {
    const state = { ...this.get(key), ...patch };
    if (state.pending || state.uncertain) this.states.set(key, state);
    else this.states.delete(key);
    this.revision++;
    for (const notify of this.listeners) notify();
  }
}
export const OperationContext = createContext<Operations | null>(null);
export function useOperation(key: string) {
  const store = useContext(OperationContext);
  if (!store) throw Error("missing_workspace");
  const { pending, uncertain } = useSyncExternalStore(store.subscribe, () =>
    store.get(key),
  );
  return {
    pending,
    uncertain,
    current: () => store.get(key),
    setPending: (pending: PendingExtra) => store.update(key, { pending }),
    setUncertain: (uncertain?: Verification) =>
      store.update(key, { uncertain }),
  };
}
