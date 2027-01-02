import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CircleHelp } from "lucide-react";
import { useText } from "./model";

// The enclosing .help-anchor bounds the panel, including in narrow windows.
export function PageHelp({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<"hint" | "pinned" | null>(null);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(null);
    };
    const outside = (event: Event) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  return (
    <div
      ref={anchor}
      className="page-help"
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse" && !open) setOpen("hint");
      }}
      onPointerLeave={() => {
        if (open === "hint" && !anchor.current?.querySelector(":focus-visible"))
          setOpen(null);
      }}
    >
      <button
        type="button"
        className="icon"
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) setOpen("hint");
        }}
        onClick={() => setOpen(open === "pinned" ? null : "pinned")}
        aria-label={label}
        aria-describedby={open ? id : undefined}
        aria-expanded={!!open}
      >
        <CircleHelp size={17} aria-hidden />
      </button>
      {open && (
        <div className="page-hint" role="tooltip" id={id}>
          <div className="page-hint-body">{children}</div>
        </div>
      )}
    </div>
  );
}

export function TaskViewHelp({ page }: { page: string }) {
  const t = useText();
  switch (page) {
    case "unassigned":
      return (
        <PageHelp
          label={t(
            "为什么任务没有所属清单？",
            "Why are these tasks unassigned?",
          )}
        >
          {t(
            "这些任务原先所属的清单已被删除。打开任务，在「所属清单」中重新选择清单并保存。",
            "The original lists were deleted. Open a task, choose a new list under “List” and save.",
          )}
        </PageHelp>
      );
    case "today":
      return (
        <PageHelp
          label={t("哪些任务会出现在今天？", "Which tasks appear in Today?")}
        >
          {t(
            "这里显示计划在今天办理、今天到期或已逾期的未完成任务。",
            "Open tasks appear here if they’re planned for today, due today or overdue.",
          )}
        </PageHelp>
      );
    case "planned":
      return (
        <PageHelp
          label={t("哪些任务算作已计划？", "Which tasks appear in Planned?")}
        >
          {t(
            "设置了计划日期或截止日期的未完成任务都会出现在这里。只设置提醒的任务不会显示。",
            "Open tasks with a planned date or a due date appear here. A reminder alone doesn’t count.",
          )}
        </PageHelp>
      );
    default:
      return null;
  }
}
