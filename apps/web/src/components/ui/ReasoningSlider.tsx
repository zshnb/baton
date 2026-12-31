import type { Model } from "@baton/harness";
import type { CSSProperties } from "react";
import { Popover } from "@base-ui/react/popover";
import { ChevronUp } from "lucide-react";
import { reasoningEffort, reasoningStops, type ModelChoice } from "../../model-choices.ts";

export function ReasoningSlider({ model, choice, reasoning, disabled, onChange, label = "Reasoning level" }: {
  model?: Model;
  choice?: ModelChoice;
  reasoning?: string;
  disabled?: boolean;
  onChange: (modelId: string, reasoning?: string) => void;
  label?: string;
}) {
  const stops = model ? reasoningStops(model, choice) : [];
  const effort = reasoningEffort(model, reasoning);
  const index = Math.max(0, stops.findIndex(stop => stop.modelId === model?.id && stop.value === (effort ?? "")));
  if (stops.length < 2) return null;
  const currentLabel = stops[index].label;
  return <Popover.Root>
    <Popover.Trigger type="button" className="reasoning-trigger" disabled={disabled}
      openOnHover delay={80} closeDelay={160} aria-label={`${label} · ${currentLabel}`}>
      {currentLabel}<ChevronUp size={12} aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="ui-positioner" side="top" sideOffset={5} collisionPadding={10}>
        <Popover.Popup className="reasoning-slider ui-floating" aria-label={label}
          style={{ "--reasoning-progress": index / (stops.length - 1) } as CSSProperties}>
          <input type="range" min={0} max={stops.length - 1} step={1} value={index}
            aria-label={label} aria-orientation="vertical" aria-valuetext={currentLabel} disabled={disabled}
            onChange={event => {
              const stop = stops[event.currentTarget.valueAsNumber];
              if (stop) onChange(stop.modelId, choice?.variants ? undefined : stop.value || undefined);
            }} />
          <span className="reasoning-rail" aria-hidden="true">
            <span className="reasoning-stops">
              {stops.map((stop, position) => <i key={stop.value} data-filled={position < index || undefined} />)}
            </span>
            <span className="reasoning-thumb">
              <span className="reasoning-value">{currentLabel}</span>
            </span>
          </span>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
