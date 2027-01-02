export function extractSlashCommandOptions(
  raw: unknown,
): Record<string, string | number | boolean> | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const data = (raw as Record<string, unknown>).data;
  if (typeof data !== "object" || data === null) return undefined;
  const rawOptions = (data as Record<string, unknown>).options;
  if (!Array.isArray(rawOptions)) return undefined;
  const result: Record<string, string | number | boolean> = {};
  const collect = (items: unknown[]) => {
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      const option = item as Record<string, unknown>;
      const value = option.value;
      if (
        typeof option.name === "string" &&
        option.name &&
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      ) {
        result[option.name] = value;
        continue;
      }
      if (Array.isArray(option.options)) collect(option.options);
    }
  };
  collect(rawOptions);
  return Object.keys(result).length > 0 ? result : undefined;
}
