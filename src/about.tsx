import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { Check, Copy } from "lucide-react";
import { Modal } from "./controls";
import { useText, type Lang } from "./model";

type BuildInfo = {
  version: string;
  build: string | null;
  platform: string;
  arch: string;
};

const icon = new URL("../src-tauri/icons/128x128.png", import.meta.url).href;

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
  const [info, setInfo] = useState<BuildInfo>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [closing, setClosing] = useState(false);
  const [copy, setCopy] = useState<"ready" | "pending" | "copied" | "manual">(
    "ready",
  );
  const manual = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    let current = true;
    void invoke<BuildInfo>("build_info").then(
      (result) => {
        if (current) setInfo(result);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);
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
        <img width="60" height="60" alt="" src={icon} />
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
        ) : failed ? (
          <div role="alert">
            <p>{t("无法读取版本信息", "Unable to read version info")}</p>
            <button
              onClick={() => {
                setFailed(false);
                setAttempt((n) => n + 1);
              }}
            >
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
