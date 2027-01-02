import { useRef } from "react";
import { flushSync } from "react-dom";

// The outgoing page must stop accepting edits as soon as a route is chosen.
// Only the latest choice may commit, even if a snapshot callback arrives late.
export function usePageTransition() {
  const sequence = useRef(0);
  const fallback = useRef<Animation | undefined>(undefined);
  const transition = useRef<ViewTransition | undefined>(undefined);
  return (main: HTMLElement, change: () => void, samePage: boolean) => {
    const turn = ++sequence.current;
    transition.current?.skipTransition();
    fallback.current?.cancel();
    const commit = () => {
      if (turn !== sequence.current) return;
      main.inert = false;
      main.removeAttribute("aria-hidden");
      flushSync(change);
    };
    if (
      samePage ||
      document.hidden ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      commit();
      return;
    }
    main.inert = true;
    main.setAttribute("aria-hidden", "true");
    if (document.startViewTransition) {
      transition.current = document.startViewTransition(commit);
      // Superseding a pending capture rejects ready. The update still runs,
      // and failures unrelated to cancellation must remain visible.
      void transition.current.ready.catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
      return;
    }
    // Older WebViews have no snapshot API. Keep a single live draft and
    // switch it at the opacity minimum instead of duplicating the DOM.
    const exit = main.animate({ opacity: [1, 0] }, 65);
    fallback.current = exit;
    exit.onfinish = () => {
      if (turn !== sequence.current) return;
      commit();
      fallback.current = main.animate(
        { opacity: [0, 1] },
        {
          duration: 120,
          easing: "ease-out",
        },
      );
    };
  };
}
