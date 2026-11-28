import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "./client.ts";

export const themes = ["system", "light", "dark"] as const;
export type Theme = (typeof themes)[number];

const scheme = () => document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')!;

export function currentTheme(): Theme {
  const { content } = scheme();
  return content === "light" || content === "dark" ? content : "system";
}

export async function setTheme(theme: Theme) {
  const meta = scheme();
  const desktop = meta.hasAttribute("data-desktop");
  if (desktop) await api("/appearance", { theme });
  else if (theme === "system") localStorage.removeItem("baton.theme");
  else localStorage.setItem("baton.theme", theme);
  meta.content = theme === "system" ? "light dark" : theme;
  if (desktop) await getCurrentWindow().setTheme(theme === "system" ? null : theme);
}
