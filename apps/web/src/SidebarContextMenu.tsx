import type { ReactElement, ReactNode } from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { Menu } from "@base-ui/react/menu";
import { Ellipsis } from "lucide-react";

export type SidebarAction = { label: string; icon: ReactNode; run: () => void; danger?: boolean; disabled?: boolean };

export function SidebarContextMenu({ label, children, actions }: {
  label: string; children: ReactElement; actions: SidebarAction[];
}) {
  function items({ Item, Separator }: Pick<typeof Menu, "Item" | "Separator">) {
    return actions.map((action) => <span key={action.label} className="sidebar-menu-entry">
      {action.danger && <Separator className="menu-separator" />}
      <Item className="file-menu-item" data-danger={action.danger || undefined} disabled={action.disabled} onClick={action.run}>
        {action.icon}{action.label}
      </Item>
    </span>);
  }
  return <>
    <ContextMenu.Root>
      <ContextMenu.Trigger render={children} />
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="ui-positioner" sideOffset={3} collisionPadding={8}>
          <ContextMenu.Popup className="ui-floating file-menu" aria-label={label}>{items(ContextMenu)}</ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
    <Menu.Root>
      <Menu.Trigger className="icon-button sidebar-more" aria-label={label}><Ellipsis size={15} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="ui-positioner" sideOffset={4} align="end" collisionPadding={8}>
          <Menu.Popup className="ui-floating file-menu" aria-label={label}>{items(Menu)}</Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  </>;
}
