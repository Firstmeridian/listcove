import { invoke } from "@tauri-apps/api/core";
import type { CategoryEvidence } from "./category-labels";
import type { WorkspaceOwner } from "./filter-scope";
import {
  isRefusal,
  type CatalogWrite,
  type FileOutput,
  type ListWrite,
} from "./model";
import { restoredField, taskRow, type Edits } from "./task-command";

export type BoardAction = ListWrite | Exclude<CatalogWrite, `create_${string}`>;
type Action =
  | "prepare_import"
  | "finish_import"
  | BoardAction
  | keyof Edits
  | "delete_task"
  | "restore_field"
  | "generate_occurrences"
  | "restore_backup"
  | FileOutput;
type Target = WorkspaceOwner & { id?: string };
export type ReloadCheck = WorkspaceOwner & {
  id: string;
  ticket: string;
  action: Action;
  field?: string | null;
};
function acknowledge(ticket: string) {
  // Never interpret loss of a housekeeping reply as failure of the
  // actual write. At worst the next reload asks for another review.
  void invoke("dispatch", {
    op: "acknowledge_action",
    input: {},
    ticket,
  }).catch(() => {});
}

type State = { workspace_id: string; writer_id: string; fresh: boolean };

// A timeout may precede admission to the writer. Retire exactly this
// permit under its lock before starting a read that can unlock the UI.
// The renderer keeps the chosen path for file feedback. No draft or
// restoration payload is required to retire a permit.
export class Unconfirmed extends Error {
  constructor(
    readonly action: Action,
    private readonly target: Target,
    private readonly ticket: string,
  ) {
    super("result_unknown");
  }
  get id() {
    return this.target.id;
  }
  acknowledge() {
    acknowledge(this.ticket);
  }
  async retire() {
    const state = await invoke<State & { id?: string }>("dispatch", {
      op: "retire_action",
      input: { ...this.target, action: this.action },
      ticket: this.ticket,
    });
    if (this.action === "restore_backup") {
      if (
        !state?.workspace_id ||
        state.writer_id !== this.target.expected_writer_id ||
        typeof state.fresh !== "boolean"
      )
        throw Error("invalid_workspace_receipt");
      return state;
    }
    if (!state?.id || state.id !== this.target.id)
      throw Error("invalid_task_receipt");
  }
}

export async function checkedAction<T>(
  action: Action,
  {
    id,
    expected_workspace_id,
    expected_writer_id,
    since,
  }: Target & { since?: string },
  send: (ticket: string) => Promise<T>,
) {
  const input = {
    action,
    id,
    expected_workspace_id,
    expected_writer_id,
    since,
  };
  let ticket: string;
  let review: boolean | undefined;
  try {
    ({ ticket, review } = await invoke<{ ticket: string; review?: boolean }>(
      "dispatch",
      {
        op: "reserve_action",
        input,
      },
    ));
    if (!ticket || typeof ticket !== "string") throw Error();
  } catch (error) {
    if (isRefusal(error)) throw error;
    // The business request has not left this process.
    throw { kind: "refused", message: "action_not_issued" };
  }
  try {
    const receipt = await send(ticket);
    if (review) acknowledge(ticket);
    return receipt;
  } catch (error) {
    if (isRefusal(error)) throw error;
    throw new Unconfirmed(action, input, ticket);
  }
}

export function changeTask(
  op: "restore_field" | "delete_task",
  input: WorkspaceOwner & {
    id: string;
    expected_version: string;
    expected_list_name: string | null;
    event_id?: string;
    field?: string;
    expected_names?: Record<string, string>;
    expected_tags?: Record<string, CategoryEvidence>;
  },
  reviewedValue?: unknown,
) {
  return checkedAction(op, input, async (ticket) => {
    const value = await invoke("dispatch", { op, input, ticket });
    if (
      !taskRow(value) ||
      value.id !== input.id ||
      (op === "delete_task"
        ? !value.deleted
        : !restoredField(value, input.field, reviewedValue))
    )
      throw Error("invalid_task_receipt");
    return value;
  });
}

export function generate(
  input: WorkspaceOwner & {
    id: string;
    expected_version: string;
    through: string;
  },
) {
  const op = "generate_occurrences";
  return checkedAction(op, input, async (ticket) => {
    const result = await invoke<{ ids: string[] }>("dispatch", {
      op,
      input,
      ticket,
    });
    if (
      !Array.isArray(result?.ids) ||
      result.ids.some(
        (id) => typeof id !== "string" || !id || id === input.id,
      ) ||
      new Set(result.ids).size !== result.ids.length
    )
      throw Error("invalid_generation_receipt");
    return result;
  });
}

export function restoreBackup(
  input: WorkspaceOwner & { path: string; expected_backup_sha256: string },
) {
  const op = "restore_backup";
  return checkedAction(op, input, async (ticket) => {
    const result = await invoke<Pick<State, "workspace_id" | "writer_id">>(
      "dispatch",
      { op, input, ticket },
    );
    if (
      !result?.workspace_id ||
      result.writer_id !== input.expected_writer_id ||
      result.workspace_id === input.expected_workspace_id
    )
      throw Error("invalid_workspace_receipt");
    return result;
  });
}
