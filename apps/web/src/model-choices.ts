import type { Model } from "@baton/harness";
import type { Provider } from "./types.ts";

export type ModelChoice = { model: Model; label: string; variants?: Model[] };

const effortOrder = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "thinking"];
const effortSuffix = /(?:\s*\(\s*|[-_·\s]+)(?:off|none|minimal|low|medium|high|xhigh|extra[-_\s]+high|max|thinking)\s*\)?$/i;

export function orderedEfforts(efforts: readonly string[]) {
  return [...new Set(efforts)].sort((a, b) => {
    const rank = (value: string) => effortOrder.indexOf(value) + 1 || effortOrder.length + 1;
    return rank(a) - rank(b);
  });
}

export function modelChoices(provider: Provider, models: readonly Model[]): ModelChoice[] {
  if (provider !== "antigravity") return models.map(model => ({ model, label: model.label }));
  const families = new Map<string, Model[]>();
  for (const model of models) {
    if (!model.defaultReasoning || !/^gemini(?:[-_]|\s)/i.test(model.id)) continue;
    const label = model.label.replace(effortSuffix, "").trim();
    if (!label) continue;
    const family = families.get(label) ?? [];
    family.push(model);
    families.set(label, family);
  }
  const emitted = new Set<string>();
  return models.flatMap(model => {
    const label = model.label.replace(effortSuffix, "").trim();
    const family = families.get(label);
    if (!family?.includes(model) || family.length < 2 ||
      new Set(family.map(member => member.defaultReasoning)).size !== family.length) {
      return [{ model, label: model.label }];
    }
    if (emitted.has(label)) return [];
    emitted.add(label);
    const variants = orderedEfforts(family.map(member => member.defaultReasoning!)).map(effort =>
      family.find(member => member.defaultReasoning === effort)!);
    return [{ model: family.find(member => member.isDefault) ?? family[0], label, variants }];
  });
}

export function matchesModel(choice: ModelChoice, id: string | undefined) {
  return choice.model.id === id || !!choice.variants?.some(model => model.id === id);
}

export function reasoningEffort(model: Model | undefined, effort?: string) {
  return effort && model?.reasoning?.includes(effort) ? effort : model?.defaultReasoning;
}

export function effortLabel(effort: string) {
  return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function reasoningStops(model: Model, choice?: ModelChoice) {
  if (choice?.variants) return choice.variants.map(variant => ({
    modelId: variant.id, value: variant.defaultReasoning!, label: effortLabel(variant.defaultReasoning!),
  }));
  const efforts = orderedEfforts(model.reasoning ?? []);
  if (!efforts.length) return [];
  const stops = efforts.map(value => ({ modelId: model.id, value, label: effortLabel(value) }));
  if (!model.defaultReasoning || !efforts.includes(model.defaultReasoning)) {
    stops.unshift({ modelId: model.id, value: "", label: "Default" });
  }
  return stops;
}
