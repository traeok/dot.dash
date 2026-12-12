import { useEffect, useRef } from "react";

const DELAY = 350;

/**
 * One tooltip for the whole page. Anything with a `data-tip` attribute gets a
 * label on hover and on keyboard focus. It lives in the top layer, so tiles
 * and scrolling lists cannot clip it and it shows above the open sheet.
 */
export function Tips() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const tip = ref.current;
    if (!tip) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: Element | null = null;
    let lastHidden = 0;

    const place = (target: Element) => {
      tip.textContent = target.getAttribute("data-tip");
      if (!tip.matches(":popover-open")) tip.showPopover();
      const box = target.getBoundingClientRect();
      const size = tip.getBoundingClientRect();
      const left = Math.min(
        Math.max(8, box.left + box.width / 2 - size.width / 2),
        window.innerWidth - size.width - 8,
      );
      const above = box.top - size.height - 6;
      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(above < 8 ? box.bottom + 6 : above)}px`;
      tip.dataset.show = "";
    };

    const hide = () => {
      clearTimeout(timer);
      if (current) lastHidden = Date.now();
      current = null;
      delete tip.dataset.show;
      if (tip.matches(":popover-open")) tip.hidePopover();
    };

    const show = (target: Element, immediately: boolean) => {
      if (target === current) return;
      hide();
      current = target;
      // Moving straight from one labelled control to the next skips the wait.
      const wait = immediately || Date.now() - lastHidden < 400 ? 0 : DELAY;
      timer = setTimeout(() => current === target && target.isConnected && place(target), wait);
    };

    const find = (event: Event) =>
      event.target instanceof Element ? event.target.closest("[data-tip]") : null;

    const onOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = find(event);
      if (target) show(target, false);
      else if (current) hide();
    };
    const onFocus = (event: FocusEvent) => {
      const target = find(event);
      if (target?.matches(":focus-visible")) show(target, true);
    };

    document.addEventListener("pointerover", onOver);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", hide);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("scroll", hide, true);
    return () => {
      hide();
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("pointerdown", hide);
      document.removeEventListener("scroll", hide, true);
    };
  }, []);

  return <div ref={ref} className="tip" popover="manual" role="tooltip" />;
}
