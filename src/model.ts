import { invoke } from "@tauri-apps/api/core";
import { createContext, useContext, useMemo } from "react";

export type Lang = "zh-CN" | "en";
export const Language = createContext<Lang>("zh-CN");
export const useLanguage = () => useContext(Language);
// Match the Rust host's treatment of U+0085 (NEXT LINE) as well as the
// whitespace already trimmed by the editor. Interior text is untouched.
export function trimName(s: string) {
  if (!s.includes("\u0085")) return s.trim();
  const space = /[\s\u0085]/u;
  let first = 0,
    last = s.length;
  while (first < last && space.test(s[first])) first++;
  while (last > first && space.test(s[last - 1])) last--;
  return s.slice(first, last);
}
export function useText() {
  const lang = useLanguage();
  return (zh: string, en: string) => (lang === "en" ? en : zh);
}
export type ListQualifier = { label: string; group_id?: string | null };
export type Category = {
  // Present only for a list whose live display needs disambiguation.
  qualifiers?: Partial<Record<Lang, ListQualifier>>;
  id: string;
  name: string;
  deleted: boolean;
  group_id?: string | null;
};
export type TimeIntent = { at: string; timezone: string };
export type CivilTime = { local: string; offset: string; ambiguous: boolean };
// A task read projects both fields in one zone. A local save can combine
// a retained draft in its entry zone with another field from a newer read.
export type EditorTimes = {
  timezone: string;
  due?: CivilTime & { zone: string };
  reminder?: CivilTime & { zone: string };
};
export type Due = TimeIntent | { date: string };
export type Step = { id: string; title: string; completed: boolean };
export type Attachment = {
  id: string;
  name: string;
  sha256: string;
  size: number;
};
export type Task = {
  id: string;
  title: string;
  notes: string;
  list_id: string;
  unassigned?: boolean;
  tag_ids: string[];
  priority: "important" | "normal";
  state: "open" | "completed";
  planned_date: string | null;
  due: Due | null;
  // Read-only query and detail projections from the core's time-zone rules.
  due_day?: string;
  due_minute?: string;
  calendar_hint?: string | null;
  editor_times?: EditorTimes;
  reminder: TimeIntent | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted: boolean;
  version: string;
  conflicts: Record<string, unknown[]>;
  steps: Step[];
  attachments: Attachment[];
  series_id?: string;
  original_date?: string;
  recurrence?: {
    frequency: string;
    start: string;
    timezone: string;
    interval: number;
    until: string | null;
  };
};
export type View = {
  id: string;
  name?: string;
  version?: string;
  sort?: string;
  base?: { sort?: string };
  order?: string[];
  conflicts?: Record<string, unknown[]>;
};
export type StoredCategory = Category & {
  version: string;
  conflicts?: { name?: string[]; group_id?: (string | null)[] };
};
export type WorkspaceMeta = {
  category_labels?: {
    groups: Record<Lang, Record<string, string>>;
    tags: Record<string, string>;
  };
  revision: string;
  groups: StoredCategory[];
  lists: StoredCategory[];
  tags: StoredCategory[];
  views: View[];
  workspace_id: string;
  writer_id: string;
};
export type Query = {
  view?: string;
  text?: string;
  list_ids?: string[];
  tag_ids?: string[];
  tag_mode?: "any" | "all";
  state?: string;
  from?: string;
  to?: string;
  dimension?: "planned" | "due";
  undated?: boolean;
  today?: string;
  timezone?: string;
  sort?: string;
  offset?: number;
  limit?: number;
};
// Detail reads and writes have their own checked contracts in task-command.
export type ListWrite =
  | "save_view"
  | "reorder"
  | "restore_task"
  | "set_task_completed"
  | "update_task";
export type CatalogWrite =
  | "resolve_category"
  | `${"create" | "rename" | "delete"}_${"tag" | "list" | "group"}`;
// File writes must acquire and consume a destination permit.
export type FileOutput = "file_export" | "file_attachment" | "backup";
type GeneralOperation =
  | ListWrite
  | CatalogWrite
  | "window_checkpoint"
  | "begin_window"
  | "workspace_meta"
  | "search_tasks"
  | "stats"
  | "check_task_selection"
  | "history"
  | "desktop_clock"
  | "list_timezones"
  | "resolve_editor_time"
  | "reminder_state"
  | "reminder_set"
  | "reminder_test"
  | "preview_export"
  | "file_preview"
  | "prepare_import"
  | "check_import"
  | "finish_import"
  | "file_import"
  | "preview_backup"
  | "cancel_backup_preview"
  | "ai_state"
  | "ai_create"
  | "ai_grant"
  | "ai_revoke"
  | "sync_status"
  | "sync_now"
  | "sync_auto"
  | "sync_invite"
  | "sync_join"
  | "sync_confirm"
  | "sync_remove";
type Action = <T = unknown>(
  op: GeneralOperation,
  input?: Record<string, unknown>,
  origin?: string,
) => Promise<T>;
export const call: Action = (op, input = {}, origin) =>
  invoke("dispatch", { op, input, origin });
export const systemTimezone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export type Clock = {
  zone: string;
  day: string;
  unsupported?: string;
};
export const DesktopClock = createContext<
  Clock & {
    system: string;
    switching: boolean;
    failure?: string;
    retry?: () => void;
  }
>({ zone: "UTC", day: "", system: "UTC", switching: false });
export const useClock = () => useContext(DesktopClock);

// Rust str::trim includes NEXT LINE and retains a literal U+FEFF. Do not
// collapse interior spaces or compare a display label with the stored name.
export function storedName(name: string) {
  const space = /\p{White_Space}/u;
  let start = 0,
    end = name.length;
  while (start < end && space.test(name[start])) start++;
  while (end > start && space.test(name[end - 1])) end--;
  return name.slice(start, end);
}

// Check civil fields without Date.parse: it normalizes impossible dates,
// rejects leap seconds and depends on the WebView. A projected local day
// can cross either boundary of the four-digit years stored by the core.
const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export function validCivilDay(value: unknown, projected = false) {
  if (typeof value !== "string" || (!projected && value.length !== 10))
    return false;
  const parts = /^(\d{4}|-0001|\+10000)-(\d\d)-(\d\d)$/.exec(value);
  if (!parts) return false;
  const year = Number(parts[1]),
    month = Number(parts[2]),
    date = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const last = month === 2 && leap ? 29 : monthLengths[month - 1];
  return !!last && date > 0 && date <= last;
}

// Chrono keeps a leap second in the minute that contains :59. JS Date
// cannot represent :60. Only project it for the minute-resolution UI.
export function displayInstant(value: string) {
  const parts =
    /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+−-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!parts) return null;
  const [, day, minute, seconds, offset] = parts;
  const zone = offset === "z" ? "Z" : offset.replace("−", "-");
  const date = new Date(
    day + "T" + minute + ":" + (seconds === "60" ? "59" : seconds) + zone,
  );
  return Number.isNaN(date.getTime()) ? null : date;
}
export const available = <T extends Category>(items: T[]) =>
  items.filter((item) => !item.deleted);
export function dueDay(task: Task) {
  if (!task.due) return null;
  return "date" in task.due ? task.due.date : (task.due_day ?? null);
}
export const labelOf = (c: Pick<Category, "id" | "name">, lang: Lang) =>
  c.id === "inbox" ? (lang === "en" ? "Inbox" : "收集箱") : c.name;
export type Prefs = {
  lang: Lang;
  appearance: string;
  week: number;
  dates: string;
  timezone?: string;
};
export const Preferences = createContext<Prefs>({
  lang: "zh-CN",
  appearance: "system",
  week: 1,
  dates: "localized",
});
export function useDate() {
  const p = useContext(Preferences);
  const { zone } = useClock();
  return useMemo(() => {
    const iso = p.dates === "iso";
    const options: Intl.DateTimeFormatOptions = {
      year: "numeric",
      month: iso ? "2-digit" : "short",
      day: iso ? "2-digit" : "numeric",
      timeZone: zone,
    };
    // A date-only value exists even when a zone skipped that civil day.
    const day = new Intl.DateTimeFormat(p.lang, {
      ...options,
      timeZone: "UTC",
    });
    const time = new Intl.DateTimeFormat(iso ? "sv-SE" : p.lang, {
      ...options,
      hour: "numeric",
      minute: "2-digit",
    });
    return (value: string) => {
      if (!value) return "";
      if (value.length === 10) {
        const date = new Date(value + "T12:00:00Z");
        return iso || Number.isNaN(date.getTime()) ? value : day.format(date);
      }
      const date = displayInstant(value);
      return date ? time.format(date) : value;
    };
  }, [p.lang, p.dates, zone]);
}
export function localRead<T>(key: string, initial: T): T {
  try {
    const raw = localStorage.getItem("listcove." + key);
    return raw ? (JSON.parse(raw) as T) : initial;
  } catch {
    return initial;
  }
}
export function localWrite(key: string, value: unknown) {
  localStorage.setItem("listcove." + key, JSON.stringify(value));
}
// Only the writer can attest that it rejected a command before commit.
// A transport exception can carry exactly the same text.
export function isRefusal(
  error: unknown,
): error is { kind: "refused"; message: string } {
  return (
    !!error &&
    typeof error === "object" &&
    "kind" in error &&
    error.kind === "refused" &&
    "message" in error &&
    typeof error.message === "string"
  );
}
export function errorMessage(error: unknown) {
  return error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : typeof error === "string"
      ? error
      : (JSON.stringify(error) ?? "unknown_error");
}

export function actionMessage(error: unknown, t: ReturnType<typeof useText>) {
  const message = errorMessage(error);
  return [
    "action_expired",
    "action_not_issued",
    "pending_action_limit",
    "action_changed",
  ].includes(message)
    ? t(
        "本次操作未执行。请核对后重试。",
        "Nothing was applied. Review and try again.",
      )
    : message;
}
