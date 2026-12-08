import type { PermissionMode } from "@baton/harness";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Select } from "./Controls.tsx";

const permissionOptions = [
  { value: "auto", label: "Auto", detail: "Uses the agent’s standard safety checks and asks for approval when required.", icon: <ShieldCheck size={15} aria-hidden="true" /> },
  { value: "full-access", label: "Full Access", detail: "Uses your account permissions and skips tool approvals.", icon: <ShieldAlert size={15} aria-hidden="true" />, tone: "danger" },
] as const;

export function PermissionSelect({ value, onChange, disabled, labelledBy, compact }: {
  value: PermissionMode | null;
  onChange: (mode: PermissionMode) => void;
  disabled?: boolean;
  labelledBy?: string;
  compact?: boolean;
}) {
  const className = compact ? "permission-mode" : "settings-permission";
  return <Select label="Permission mode" labelledBy={labelledBy} value={value}
    className={className + (value === "full-access" ? " full-access" : "")}
    side={compact ? "top" : "bottom"} placeholder="Choose a mode" options={permissionOptions} disabled={disabled} onChange={onChange} />;
}
