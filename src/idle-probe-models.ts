const defaultProbeModels = ["gpt-6.1-sol", "gpt-5.6-terra", "gpt-5.6-sol"] as const;

export function selectIdleProbeModels(
  modelNames: unknown,
  fallbackModel: string,
  preferredModels: readonly string[] = defaultProbeModels,
  mappingConfigured = Array.isArray(modelNames) && modelNames.length > 0,
): string[] {
  const names = Array.isArray(modelNames)
    ? modelNames.map((value) => String(value).trim()).filter(Boolean)
    : [];
  if (!mappingConfigured) return [fallbackModel];
  const normalized = new Map(names.map((name) => [name.toLowerCase(), name]));
  const matches = preferredModels
    .map((model) => normalized.get(model.toLowerCase()))
    .filter((model): model is string => model !== undefined);
  return [...new Set(matches)];
}

export function selectIdleProbeModel(
  modelNames: unknown,
  fallbackModel: string,
  preferredModels: readonly string[] = defaultProbeModels,
  mappingConfigured = Array.isArray(modelNames) && modelNames.length > 0,
): string | null {
  return selectIdleProbeModels(modelNames, fallbackModel, preferredModels, mappingConfigured)[0] ?? null;
}
