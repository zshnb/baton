import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesModel, modelChoices, reasoningStops } from "../src/model-choices.ts";

test("Gemini families retain each native ID and resolve an existing level selection", () => {
  const high = { id: "gemini-4-neon-high", label: "Gemini Neon (High)", defaultReasoning: "high", isDefault: true };
  const extraHigh = { id: "gemini-4-neon-xhigh", label: "Gemini Neon (Extra High)", defaultReasoning: "xhigh" };
  const low = { id: "gemini-4-neon-low", label: "Gemini Neon (Low)", defaultReasoning: "low" };
  const carbon = { id: "gemini-4-carbon-low", label: "Gemini Carbon (Low)", defaultReasoning: "low" };
  const orchestrator = { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" };
  const [neonChoice, carbonChoice, orchestrationChoice] = modelChoices("antigravity", [high, extraHigh, low, carbon, orchestrator]);

  assert.equal(neonChoice.label, "Gemini Neon");
  assert.equal(neonChoice.model, high);
  assert.equal(matchesModel(neonChoice, extraHigh.id), true);
  assert.equal(matchesModel(neonChoice, carbon.id), false);
  assert.deepEqual(reasoningStops(extraHigh, neonChoice), [
    { modelId: low.id, value: "low", label: "Low" },
    { modelId: high.id, value: "high", label: "High" },
    { modelId: extraHigh.id, value: "xhigh", label: "Extra high" },
  ]);
  assert.equal(carbonChoice.model, carbon);
  assert.deepEqual(reasoningStops(carbon, carbonChoice), []);
  assert.equal(orchestrationChoice.label, orchestrator.label);
});

test("ambiguous Gemini labels keep their original choices and hidden variants are never synthesized", () => {
  const models = [
    { id: "gemini-test-low", label: "Gemini Test (Low)", defaultReasoning: "low" },
    { id: "gemini-other-low", label: "Gemini Test (Low)", defaultReasoning: "low" },
    { id: "gemini-test-high", label: "Gemini Test (High)", defaultReasoning: "high" },
  ];
  assert.deepEqual(modelChoices("antigravity", models).map(choice => choice.model.id), models.map(model => model.id));
  assert.deepEqual(reasoningStops(models[0], modelChoices("antigravity", models.slice(0, 1))[0]), []);
});

test("explicit reasoning uses the original model ID for each slider stop", () => {
  const model = { id: "gpt-5", label: "GPT-5", reasoning: ["high", "low", "medium"], defaultReasoning: "medium" };
  assert.deepEqual(reasoningStops(model).map(stop => [stop.modelId, stop.value]), [
    ["gpt-5", "low"], ["gpt-5", "medium"], ["gpt-5", "high"],
  ]);
  assert.equal(reasoningStops({ ...model, defaultReasoning: undefined })[0].label, "Default");
});
