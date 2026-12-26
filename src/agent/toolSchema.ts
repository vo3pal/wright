import type { Tool } from "./types.js";
import type { ProviderTool } from "../providers/types.js";

export function toProviderTool(tool: Tool): ProviderTool {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of tool.parameters) {
    if (p.internal) continue;
    const schema: Record<string, unknown> = p.schema
      ? { ...p.schema, description: p.description }
      : { description: p.description };
    if (!p.schema) {
      switch (p.type ?? "string") {
        case "enum":
          schema.type = "string";
          schema.enum = p.enumValues ?? [];
          break;
        case "integer":
          schema.type = "integer";
          break;
        case "number":
          schema.type = "number";
          break;
        case "boolean":
          schema.type = "boolean";
          break;
        case "array":
          schema.type = "array";
          schema.items = {};
          break;
        case "object":
          schema.type = "object";
          schema.additionalProperties = true;
          break;
        case "json":
          // Omitting `type` deliberately permits any JSON scalar, array, or
          // object. This matches tools such as set_property whose value is
          // polymorphic, instead of advertising an incorrect string-only API.
          break;
        default:
          schema.type = "string";
      }
    }
    properties[p.name] = schema;
    if (p.required) required.push(p.name);
  }
  return {
    name: tool.name,
    description: tool.example
      ? `${tool.description}\n\nExample arguments (native JSON): ${tool.example}`
      : tool.description,
    parameters: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}

