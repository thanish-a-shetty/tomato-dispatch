/** The JSON Schema subset used both to validate requests and to generate /openapi.json. */
export type Schema = {
  type: "object" | "array" | "string" | "number" | "integer" | "boolean";
  description?: string;
  example?: unknown;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
};
export type Issue = { path: string; message: string };

export function validate(schema: Schema, value: any, path = "body"): Issue[] {
  const fail = (message: string): Issue[] => [{ path, message }];
  switch (schema.type) {
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("must be an object");
      const issues: Issue[] = [];
      for (const key of schema.required ?? [])
        if (value[key] === undefined || value[key] === null) issues.push({ path: `${path}.${key}`, message: "is required" });
      for (const [key, child] of Object.entries(schema.properties ?? {}))
        if (value[key] !== undefined && value[key] !== null) issues.push(...validate(child, value[key], `${path}.${key}`));
      return issues;
    }
    case "array":
      if (!Array.isArray(value)) return fail("must be an array");
      if (value.length < (schema.minItems ?? 0)) return fail(`must have at least ${schema.minItems} item(s)`);
      if (value.length > (schema.maxItems ?? Infinity)) return fail(`must have at most ${schema.maxItems} items`);
      return schema.items ? value.flatMap((v, i) => validate(schema.items!, v, `${path}[${i}]`)) : [];
    case "string":
      if (typeof value !== "string") return fail("must be a string");
      if (value.trim().length < (schema.minLength ?? 0)) return fail(`must be at least ${schema.minLength} character(s)`);
      if (value.length > (schema.maxLength ?? Infinity)) return fail(`must be at most ${schema.maxLength} characters`);
      if (schema.enum && !schema.enum.includes(value)) return fail(`must be one of ${schema.enum.join(", ")}`);
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) return fail("has an invalid format");
      return [];
    case "boolean":
      return typeof value === "boolean" ? [] : fail("must be a boolean");
    default:
      if (typeof value !== "number" || !Number.isFinite(value)) return fail("must be a number");
      if (schema.type === "integer" && !Number.isInteger(value)) return fail("must be an integer");
      if (value < (schema.minimum ?? -Infinity)) return fail(`must be >= ${schema.minimum}`);
      if (value > (schema.maximum ?? Infinity)) return fail(`must be <= ${schema.maximum}`);
      return [];
  }
}

export const lat: Schema = { type: "number", minimum: -90, maximum: 90, example: 28.6315 };
export const lng: Schema = { type: "number", minimum: -180, maximum: 180, example: 77.2167 };
export const point: Schema = {
  type: "object",
  properties: { lat, lng, address: { type: "string", maxLength: 500 } },
  required: ["lat", "lng"],
};
