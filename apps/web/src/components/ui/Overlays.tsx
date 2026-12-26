import { useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Collapsible as BaseCollapsible } from "@base-ui/react/collapsible";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { ChevronRight } from "lucide-react";

export function Dialog({ title, close, pending = false, className, initialFocus, children }: {
  title: string;
  close: () => void;
  pending?: boolean;
  className: string;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const returnFocus = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  return <BaseDialog.Root open={open} disablePointerDismissal={pending}
    onOpenChange={(next, event) => { if (pending) event.cancel(); else setOpen(next); }}
    onOpenChangeComplete={(next) => { if (!next) close(); }}>
    <BaseDialog.Portal>
      <BaseDialog.Backdrop className="ui-dialog-backdrop" />
      <BaseDialog.Viewport className="ui-dialog-viewport">
        <BaseDialog.Popup aria-label={title} className={`ui-dialog ${className}`}
          initialFocus={initialFocus} finalFocus={returnFocus}>
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  </BaseDialog.Root>;
}

export const DialogClose = BaseDialog.Close;

export function Popover({ open, onOpenChange, trigger, label, className = "model-menu", children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactElement;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return <BasePopover.Root open={open} onOpenChange={onOpenChange}>
    <BasePopover.Trigger render={trigger} />
    <BasePopover.Portal>
      <BasePopover.Positioner side="top" sideOffset={8} align="start" collisionPadding={10} className="ui-positioner">
        <BasePopover.Popup aria-label={label} className={`${className} ui-floating`}>{children}</BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  </BasePopover.Root>;
}

export function Collapsible({ label, children, className, defaultOpen, onOpenChange, aside }: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  aside?: ReactNode;
}) {
  const trigger = <BaseCollapsible.Trigger className="ui-disclosure">{label}<ChevronRight size={14} className="activity-arrow" aria-hidden="true" /></BaseCollapsible.Trigger>;
  return <BaseCollapsible.Root defaultOpen={defaultOpen} onOpenChange={onOpenChange} className={className}>
    {aside ? <div className="ui-disclosure-heading">{trigger}{aside}</div> : trigger}
    <BaseCollapsible.Panel className="ui-disclosure-panel"><div>{children}</div></BaseCollapsible.Panel>
  </BaseCollapsible.Root>;
}
