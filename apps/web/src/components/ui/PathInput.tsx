import { useId, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, RotateCcw } from "lucide-react";
import { IconButton, Input } from "./Controls.tsx";
import { useNotify } from "./Feedback.tsx";

export function PathInput({ label, value, placeholder, onChange, browse, disabled, maxLength = 4000 }: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  browse?: "file" | "directory";
  disabled?: boolean;
  maxLength?: number;
}) {
  const id = useId();
  const notify = useNotify();
  const [picking, setPicking] = useState(false);

  async function pick() {
    setPicking(true);
    try {
      const path = await open({ directory: browse === "directory", multiple: false, title: `Choose ${label}` });
      if (typeof path === "string") onChange(path);
    } catch (failure) {
      notify({ title: "Could not open the picker", description: failure instanceof Error ? failure.message : String(failure), type: "error" });
    } finally { setPicking(false); }
  }

  return <div className="path-field">
    <label htmlFor={id}>{label}</label>
    <div className="path-input">
      <Input id={id} value={value} placeholder={placeholder} disabled={disabled || picking} maxLength={maxLength}
        spellCheck={false} autoComplete="off" onChange={(event) => onChange(event.target.value)} />
      {browse && isTauri() && <IconButton label={`Browse for ${label}`} disabled={disabled || picking} onClick={() => void pick()}>
        <FolderOpen size={15} />
      </IconButton>}
      {value && <IconButton label={`Restore default for ${label}`} disabled={disabled || picking} onClick={() => onChange("")}>
        <RotateCcw size={14} />
      </IconButton>}
    </div>
  </div>;
}
