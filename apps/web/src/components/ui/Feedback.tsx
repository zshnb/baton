import type { ReactNode } from "react";
import { CSPProvider } from "@base-ui/react/csp-provider";
import { Toast } from "@base-ui/react/toast";
import { Tooltip } from "@base-ui/react/tooltip";
import { Check, CircleAlert } from "lucide-react";

function Notifications() {
  const { toasts } = Toast.useToastManager();
  return <Toast.Portal>
    <Toast.Viewport className="ui-toast-viewport">
      {toasts.map((toast) => <Toast.Root toast={toast} key={toast.id} className="ui-toast">
        <Toast.Content className="ui-toast-content">
          {toast.type === "error" ? <CircleAlert size={16} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
          <div><Toast.Title /><Toast.Description /></div>
        </Toast.Content>
        {toast.actionProps && <Toast.Action className="button" />}
      </Toast.Root>)}
    </Toast.Viewport>
  </Toast.Portal>;
}

export function UIProvider({ children }: { children: ReactNode }) {
  return <CSPProvider disableStyleElements>
    <Tooltip.Provider delay={350} closeDelay={0}>
      <Toast.Provider limit={3} timeout={3500}>{children}<Notifications /></Toast.Provider>
    </Tooltip.Provider>
  </CSPProvider>;
}

export function useNotify() {
  return Toast.useToastManager().add;
}

export function useCopy() {
  const notify = useNotify();
  return async (text: string, success: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify({ title: success });
      return true;
    } catch {
      notify({ title: "Could not copy", description: "Select the text to copy it manually.", type: "error" });
      return false;
    }
  };
}
