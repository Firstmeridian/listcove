import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { Check, Copy, Info, ChevronRight } from "lucide-react";
import { Modal } from "./controls";
import { useText, type Lang } from "./model";

type BuildInfo = {
  version: string;
  build: string | null;
  platform: string;
  arch: string;
};

export const appIcon = new URL(
  "../src-tauri/icons/128x128.png",
  import.meta.url,
).href;

// Build identity is immutable for this webview. Settings and the native
// menu can open concurrently, including while a retry is in flight.
type Metadata = BuildInfo | "loading" | "failed" | undefined;
let metadata: Metadata;
const subscribers = new Set<() => void>();
function publish(value: Metadata) {
  metadata = value;
  for (const notify of subscribers) notify();
}
function readBuildInfo() {
  if (metadata && metadata !== "failed") return;
  publish("loading");
  void invoke<BuildInfo>("build_info").then(publish, () => publish("failed"));
}
function subscribe(notify: () => void) {
  subscribers.add(notify);
  if (!metadata) readBuildInfo();
  return () => subscribers.delete(notify);
}
function useBuildInfo() {
  return useSyncExternalStore(subscribe, () => metadata);
}

export function AboutLink({ open }: { open: () => void }) {
  const t = useText();
  const result = useBuildInfo();
  const version = typeof result === "object" ? result.version : undefined;
  const title = t("关于 ListCove", "About ListCove");
  return (
    <button
      className="panel about-link"
      type="button"
      aria-label={title}
      aria-description={version}
      aria-haspopup="dialog"
      onClick={(event) => {
        event.currentTarget.focus();
        open();
      }}
    >
      <Info aria-hidden="true" />
      <span>{title}</span>
      <small>{version}</small>
      <ChevronRight size={17} aria-hidden="true" />
    </button>
  );
}

export function useAboutMenu(lang: Lang, setOpen: (open: boolean) => void) {
  useEffect(() => {
    const subscription = listen("show-about", () => setOpen(true));
    return () => {
      void subscription.then((off) => off());
    };
  }, [setOpen]);
  useEffect(() => {
    if (isTauri() && navigator.platform.startsWith("Mac"))
      void emit("about-language", lang);
  }, [lang]);
}

export function About({ close }: { close: () => void }) {
  const t = useText();
  const result = useBuildInfo();
  const info = typeof result === "object" ? result : undefined;
  const [closing, setClosing] = useState(false);
  const [copy, setCopy] = useState<"ready" | "pending" | "copied" | "manual">(
    "ready",
  );
  const manual = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(close, 120);
    return () => window.clearTimeout(timer);
  }, [closing, close]);
  useEffect(() => {
    if (copy === "manual") manual.current?.select();
    if (copy !== "copied") return;
    const timer = window.setTimeout(() => setCopy("ready"), 2000);
    return () => window.clearTimeout(timer);
  }, [copy]);

  const systems: Record<string, string> = {
    macos: "macOS",
    linux: "Linux",
    windows: "Windows",
  };
  const arch = info?.arch === "aarch64" ? "arm64" : info?.arch;
  const platform = info
    ? (systems[info.platform] ?? info.platform) + " " + arch
    : "";
  const build = info?.build ?? t("不可用", "Unavailable");
  const text = info
    ? [
        "ListCove " + info.version,
        t("构建号", "Build") + " " + build,
        platform,
      ].join("\n")
    : "";
  async function copyVersion() {
    if (!text || copy === "pending") return;
    setCopy("pending");
    try {
      if (navigator.clipboard?.writeText)
        await navigator.clipboard.writeText(text);
      else {
        // Some WebViews have no Clipboard API. Keep selection inside the modal.
        const field = manual.current!;
        const active = document.activeElement;
        field.select();
        const ok = document.execCommand("copy");
        if (active instanceof HTMLElement) active.focus();
        if (!ok) throw Error();
      }
      setCopy("copied");
    } catch {
      setCopy("manual");
    }
  }
  function dismiss() {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) close();
    else setClosing(true);
  }
  return (
    <Modal
      className={closing ? "about closing" : "about"}
      title={t("关于 ListCove", "About ListCove")}
      close={dismiss}
    >
      <div className="about-body">
        <img width="60" height="60" alt="" src={appIcon} />
        <p>
          {t(
            "离线优先的个人任务管理应用",
            "An offline-first personal task manager",
          )}
        </p>
        {info ? (
          <>
            <dl>
              <dt>{t("版本", "Version")}</dt>
              <dd>{info.version}</dd>
              <dt>{t("构建号", "Build")}</dt>
              <dd>{build}</dd>
              <dt>{t("平台", "Platform")}</dt>
              <dd>{platform}</dd>
            </dl>
            <button
              type="button"
              aria-disabled={copy === "pending"}
              onClick={copyVersion}
            >
              {copy === "copied" ? <Check size={16} /> : <Copy size={16} />}
              <span aria-live="polite">
                {copy === "copied"
                  ? t("已复制", "Copied")
                  : t("复制版本信息", "Copy version info")}
              </span>
            </button>
            {copy === "manual" && (
              <p className="meta" role="status">
                {t(
                  "无法自动复制，请手动复制下方信息。",
                  "Copy the selected information manually.",
                )}
              </p>
            )}
            <textarea
              ref={manual}
              aria-label={t("版本信息", "Version info")}
              className={copy === "manual" ? "" : "copy-source"}
              aria-hidden={copy !== "manual"}
              tabIndex={copy === "manual" ? 0 : -1}
              readOnly
              rows={3}
              value={text}
            />
          </>
        ) : result === "failed" ? (
          <div role="alert">
            <p>{t("无法读取版本信息", "Unable to read version info")}</p>
            <button type="button" onClick={readBuildInfo}>
              {t("重试", "Retry")}
            </button>
          </div>
        ) : (
          <p role="status">{t("正在读取版本信息…", "Loading version info…")}</p>
        )}
      </div>
    </Modal>
  );
}
