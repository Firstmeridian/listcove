import { invoke } from "@tauri-apps/api/core";
import { createContext, useContext, useMemo } from "react";

export type Lang = "zh-CN" | "en";
export const Language = createContext<Lang>("zh-CN");
export const useLanguage = () => useContext(Language);
export function useText() {
  const lang = useLanguage();
  return (zh: string, en: string) => (lang === "en" ? en : zh);
}
export type Category = {
  id: string;
  name: string;
  deleted: boolean;
  group_id?: string | null;
};
export type TimeIntent = { at: string; timezone: string };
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
export type WorkspaceMeta = {
  revision: string;
  groups: Category[];
  lists: Category[];
  tags: Category[];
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
export type Action = <T = unknown>(
  op: string,
  input?: Record<string, unknown>,
) => Promise<T>;
export const call: Action = (op, input = {}) =>
  invoke("dispatch", { op, input });
export const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export function localDay(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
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
let civilFormatter: { zone: string; format: Intl.DateTimeFormat } | undefined;
export function dayAt(instant: string, zone: string) {
  const date = displayInstant(instant);
  if (!date) return null;
  if (!civilFormatter || civilFormatter.zone !== zone) {
    civilFormatter = {
      zone,
      format: new Intl.DateTimeFormat("sv-SE", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    };
  }
  return civilFormatter.format.format(date);
}
export const available = (items: Category[]) =>
  items.filter((item) => !item.deleted);
export function dueDay(task: Task, zone: string) {
  return task.due
    ? "date" in task.due
      ? task.due.date
      : dayAt(task.due.at, zone)
    : null;
}
export const labelOf = (c: Category, lang: Lang) =>
  c.id === "inbox" ? (lang === "en" ? "Inbox" : "收集箱") : c.name;
export type Prefs = {
  lang: Lang;
  appearance: string;
  week: number;
  dates: string;
};
export const Preferences = createContext<Prefs>({
  lang: "zh-CN",
  appearance: "system",
  week: 1,
  dates: "localized",
});
export function useDate() {
  const p = useContext(Preferences);
  const zone = timezone();
  return useMemo(() => {
    const iso = p.dates === "iso";
    const options: Intl.DateTimeFormatOptions = {
      year: "numeric",
      month: iso ? "2-digit" : "short",
      day: iso ? "2-digit" : "numeric",
      timeZone: zone,
    };
    const day = new Intl.DateTimeFormat(p.lang, options);
    const time = new Intl.DateTimeFormat(iso ? "sv-SE" : p.lang, {
      ...options,
      hour: "numeric",
      minute: "2-digit",
    });
    return (value: string) => {
      if (!value) return "";
      if (value.length === 10) {
        const date = new Date(value + "T12:00:00");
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
export function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : JSON.stringify(error);
}
