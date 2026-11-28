import { useEffect, useRef } from "react";
import type { DialogHTMLAttributes, MouseEvent, PointerEvent, RefObject } from "react";

function outside(event: MouseEvent<HTMLDialogElement> | PointerEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
  return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
}

export function useModal(close: () => void, pending = false): DialogHTMLAttributes<HTMLDialogElement> & {
  ref: RefObject<HTMLDialogElement | null>;
} {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  return {
    ref,
    closedby: pending ? "none" : "any",
    onClose: close,
    onCancel: (event) => { if (pending) event.preventDefault(); },
    onPointerDown: (event: PointerEvent<HTMLDialogElement>) => {
      backdropPress.current = !("closedBy" in event.currentTarget) && outside(event);
    },
    onClick: (event: MouseEvent<HTMLDialogElement>) => {
      if (!pending && backdropPress.current && outside(event)) event.currentTarget.close();
      backdropPress.current = false;
    },
  };
}
