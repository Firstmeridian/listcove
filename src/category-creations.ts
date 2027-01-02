import type { WorkspaceOwner } from "./filter-scope";
import { call, isRefusal } from "./model";

export type CategoryKind = "tag" | "list" | "group";
type Request = WorkspaceOwner & {
  idempotency_key: string;
  name: string;
  group_id?: string;
};
type Submission = {
  request: Request;
  destination?: string;
};
type Attempt = Submission &
  (
    | { phase: "sending" | "retry" }
    | { phase: "refused"; message: string; after?: number }
  );

// Rust str::trim includes NEXT LINE and retains a literal U+FEFF. Do not
// collapse interior spaces or compare a display label with the stored name.
function storedName(name: string) {
  const space = /\p{White_Space}/u;
  let start = 0,
    end = name.length;
  while (start < end && space.test(name[start])) start++;
  while (end > start && space.test(name[end - 1])) end--;
  return name.slice(start, end);
}

// A replay returns the original create result, even if the category or
// its group has subsequently been renamed or deleted.
function matches(kind: CategoryKind, request: Request, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      row.id,
    ) &&
    typeof row.version === "string" &&
    /^[a-f0-9]{64}$/.test(row.version) &&
    row.deleted === false &&
    row.name === storedName(request.name) &&
    row.group_id ===
      (kind === "list" ? (request.group_id ?? null) : undefined) &&
    !!row.conflicts &&
    typeof row.conflicts === "object" &&
    !Array.isArray(row.conflicts) &&
    !Object.keys(row.conflicts).length
  );
}

// One active create form per type in this window and writer. Entries hold
// submitted requests only. Leaving the catalog cannot release a pending slot.
export class CategoryCreations {
  private entries: Partial<Record<CategoryKind, Attempt>> = {};
  private listeners = new Set<() => void>();

  snapshot = () => this.entries;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(kind: CategoryKind, attempt?: Attempt) {
    this.entries = { ...this.entries, [kind]: attempt };
    for (const listener of this.listeners) listener();
  }

  dismiss(kind: CategoryKind, attempt: Attempt) {
    if (attempt === this.entries[kind] && attempt.phase !== "sending")
      this.set(kind);
  }

  async submit(
    kind: CategoryKind,
    current: Attempt | undefined,
    prepare: () => Submission,
    saved: () => void,
    refresh: () => void,
    awaitGroupRead: () => number,
  ) {
    if (current !== this.entries[kind] || current?.phase === "sending") return;
    const { request, destination } =
      current?.phase === "retry" ? current : prepare();
    this.set(kind, { request, destination, phase: "sending" });
    try {
      const receipt = await call(`create_${kind}`, request);
      if (!matches(kind, request, receipt))
        throw Error("invalid_category_receipt");
    } catch (error) {
      if (isRefusal(error)) {
        const { message } = error;
        const after =
          request.group_id &&
          (message === "stale_version" || message === "not_found")
            ? awaitGroupRead()
            : undefined;
        this.set(kind, {
          request,
          destination,
          phase: "refused",
          message,
          after,
        });
      } else this.set(kind, { request, destination, phase: "retry" });
      refresh();
      return;
    }
    this.set(kind);
    saved();
  }
}
