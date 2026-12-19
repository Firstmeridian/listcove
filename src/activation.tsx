import {
  useRef,
  useEffect,
  useState,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { useText } from "./model";

type Part = string | boolean | null | undefined;
type ControlEvent = SyntheticEvent<HTMLElement>;

// A label forwards activation to its checkbox after pointer release.
function control({ currentTarget }: ControlEvent) {
  return currentTarget instanceof HTMLLabelElement
    ? (currentTarget.control ?? currentTarget)
    : currentTarget;
}

// A control can survive a refresh between press and click. Compare only the
// facts defining its action, at those two events. The host still checks the
// version at dispatch. Clicks from assistive technology may have no press.
export function useActivation(onInterrupted?: () => void) {
  const t = useText();
  const [interrupted, setInterrupted] = useState(false);
  const held = useRef(new WeakMap<HTMLElement, Part[]>());
  useEffect(() => {
    if (!interrupted) return;
    const timeout = window.setTimeout(() => setInterrupted(false), 5000);
    return () => window.clearTimeout(timeout);
  }, [interrupted]);
  function guard(intent: () => Part[], activate: () => void) {
    const start = (event: ControlEvent) => {
      held.current.set(control(event), intent());
    };
    return {
      onPointerDown: start,
      onPointerCancel: (event: ControlEvent) => {
        held.current.delete(control(event));
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== " " && event.key !== "Enter") return;
        // Enter can synthesize another click on each auto-repeat.
        if (event.repeat) event.preventDefault();
        else start(event);
      },
      onClick: (event: ControlEvent) => {
        const element = control(event);
        const initial = held.current.get(element);
        held.current.delete(element);
        if (initial) {
          const now = intent();
          if (
            initial.length !== now.length ||
            initial.some((x, i) => x !== now[i])
          ) {
            onInterrupted?.();
            setInterrupted(true);
            return;
          }
        }
        setInterrupted(false);
        activate();
      },
    };
  }
  const interruption = interrupted && (
    <p role="status" className="meta">
      {t(
        "操作期间内容已更新，本次操作未执行。请核对后重试。",
        "The data changed during this action. Nothing was applied. Review and try again.",
      )}
    </p>
  );
  function checkbox(intent: () => Part[], activate: () => void) {
    const { onClick, ...press } = guard(intent, activate);
    return { ...press, onChange: onClick };
  }
  return { guard, checkbox, interruption };
}
