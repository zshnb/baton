import type { ComponentProps, ReactElement, ReactNode } from "react";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup as BaseRadioGroup } from "@base-ui/react/radio-group";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { Check, ChevronDown, LoaderCircle } from "lucide-react";

type ButtonProps = ComponentProps<"button">;

export function Button({ variant = "secondary", loading, className, children, type = "button", disabled, ...props }: ButtonProps & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  loading?: boolean;
}) {
  return <button type={type} className={["button", variant, className].filter(Boolean).join(" ")}
    {...props} disabled={disabled || loading} aria-busy={loading || undefined}>
    {loading && <LoaderCircle className="spin" size={14} aria-hidden="true" />}{children}
  </button>;
}

export function Tooltip({ text, shortcut, side, children }: {
  text: string; shortcut?: ReactNode; side?: "top" | "right" | "bottom" | "left"; children: ReactElement;
}) {
  return <BaseTooltip.Root>
    <BaseTooltip.Trigger render={children} />
    <BaseTooltip.Portal><BaseTooltip.Positioner side={side} sideOffset={7} collisionPadding={8} className="tooltip-positioner">
      <BaseTooltip.Popup className="ui-tooltip"><span>{text}</span>{shortcut}</BaseTooltip.Popup>
    </BaseTooltip.Positioner></BaseTooltip.Portal>
  </BaseTooltip.Root>;
}

export function IconButton({ label, tooltip = label, shortcut, className, type = "button", ...props }: ButtonProps & {
  label: string;
  tooltip?: string;
  shortcut?: ReactNode;
}) {
  return <Tooltip text={tooltip} shortcut={shortcut}>
    <button type={type} aria-label={label} className={className ? `icon-button ${className}` : "icon-button"} {...props} />
  </Tooltip>;
}

type Option<Value extends string> = { value: Value; label: string; detail?: string; icon?: ReactNode; tone?: "danger" };
type ChoiceProps<Value extends string> = {
  options: readonly Option<Value>[];
  value: Value | null;
  onChange: (value: Value) => void;
  disabled?: boolean;
  label: string;
  labelledBy?: string;
};

export function Select<Value extends string>({ options, value, onChange, disabled, label, labelledBy, placeholder, className, side = "bottom" }: ChoiceProps<Value> & {
  placeholder?: string;
  className?: string;
  side?: "top" | "bottom";
}) {
  return <BaseSelect.Root items={options.map(({ value, label }) => ({ value, label }))} value={value} modal={false}
    disabled={disabled} onValueChange={(next) => { if (next !== null) onChange(next); }}>
    <BaseSelect.Trigger aria-label={labelledBy ? undefined : label} aria-labelledby={labelledBy} className={`ui-select ${className ?? ""}`}>
      {options.find((option) => option.value === value)?.icon}
      <BaseSelect.Value placeholder={placeholder} className="ui-select-value" />
      <BaseSelect.Icon render={<ChevronDown size={13} aria-hidden="true" />} />
    </BaseSelect.Trigger>
    <BaseSelect.Portal>
      <BaseSelect.Positioner side={side} sideOffset={7} align="start" collisionPadding={10} alignItemWithTrigger={false} className="ui-positioner">
        <BaseSelect.Popup className="ui-select-popup ui-floating">
          <BaseSelect.List>
            {options.map(({ value, label, detail, icon, tone }) => <BaseSelect.Item key={value} value={value}
              className="ui-select-option" data-tone={tone}>
              {icon}<div className="ui-option-text"><BaseSelect.ItemText>{label}</BaseSelect.ItemText>
                {detail && <small>{detail}</small>}</div>
              <BaseSelect.ItemIndicator><Check size={14} aria-hidden="true" /></BaseSelect.ItemIndicator>
            </BaseSelect.Item>)}
          </BaseSelect.List>
        </BaseSelect.Popup>
      </BaseSelect.Positioner>
    </BaseSelect.Portal>
  </BaseSelect.Root>;
}

export function RadioChoices<Value extends string>({ options, value, onChange, disabled, label, labelledBy, className }: ChoiceProps<Value> & {
  className?: string;
}) {
  return <BaseRadioGroup aria-label={labelledBy ? undefined : label} aria-labelledby={labelledBy}
    className={`ui-radio-group ${className ?? ""}`} value={value}
    disabled={disabled} onValueChange={(next) => { if (next !== null) onChange(next); }}>
    {options.map((option) => <Radio.Root className="ui-radio" key={option.value} value={option.value}>
      <span className="ui-radio-ring"><Radio.Indicator /></span>
      <span>{option.label}{option.detail && <small>{option.detail}</small>}</span>
    </Radio.Root>)}
  </BaseRadioGroup>;
}

export function SegmentedControl<Value extends string>({ options, value, onChange, label }: ChoiceProps<Value>) {
  const index = options.findIndex((option) => option.value === value);
  return <ToggleGroup className="segments" aria-label={label} value={index < 0 ? [] : [String(index)]}
    onValueChange={([next]) => { if (next !== undefined) onChange(options[Number(next)].value); }}>
    {options.map((option, index) => <Toggle type="button" value={String(index)} key={option.value}>{option.label}</Toggle>)}
  </ToggleGroup>;
}

export function Switch({ label, ...props }: { label: string } & Pick<BaseSwitch.Root.Props, "checked" | "onCheckedChange" | "disabled">) {
  return <BaseSwitch.Root aria-label={label} className="ui-switch" {...props}><BaseSwitch.Thumb className="ui-switch-thumb" /></BaseSwitch.Root>;
}

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input className={className ? `ui-input ${className}` : "ui-input"} {...props} />;
}
