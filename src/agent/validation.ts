import type { Tool, ToolParams, ParamValue } from "./types.js";

export type CoerceResult =
  | { ok: true; values: ToolParams }
  | { ok: false; message: string };

const TRUE_VALUES = new Set(["true", "1", "yes", "y", "on"]);
const FALSE_VALUES = new Set(["false", "0", "no", "n", "off"]);

export function coerceParams(
  tool: Tool,
  raw: Record<string, unknown>,
): CoerceResult {
  const values: ToolParams = Object.create(null) as ToolParams;
  const errors: string[] = [];
  const allowedNames = new Set(
    tool.parameters.filter((parameter) => !parameter.internal).map((parameter) => parameter.name),
  );

  // Ignoring misspelled fields is dangerous for mutation tools: a model can
  // believe it supplied an essential argument while the tool silently falls
  // back to a default. Fail closed and tell it to use the published schema.
  for (const name of Object.keys(raw)) {
    if (!allowedNames.has(name)) {
      errors.push(`"${name}" is not a parameter for "${tool.name}" (allowed: ${[...allowedNames].join(", ") || "none"})`);
    }
  }

  for (const p of tool.parameters) {
    if (p.internal || !Object.hasOwn(raw, p.name)) continue;
    const rawVal = raw[p.name];
    const type = p.type ?? "string";

    // Weaker models often fill every optional field with "" or null instead
    // of leaving it out ({cursor: "", expectedRevision: "", path: ""}). Passed
    // through, those become a bogus cursor, a revision that never matches, or
    // a path that resolves to nothing. Treat them as omitted so the tool's
    // default applies.
    if (!p.required && type !== "json" && (rawVal === null || (rawVal === "" && !p.allowEmpty))) continue;

    switch (type) {
      case "string": {
        if (typeof rawVal === "string") {
          values[p.name] = rawVal;
        } else {
          errors.push(`"${p.name}" must be a string (got ${rawVal === null ? "null" : typeof rawVal})`);
        }
        break;
      }
      case "number": {
        const n = typeof rawVal === "number" ? rawVal
          : typeof rawVal === "string" && rawVal.trim() ? Number(rawVal) : NaN;
        if (!Number.isFinite(n)) {
          errors.push(`"${p.name}" must be a number (got "${String(rawVal)}")`);
        } else {
          values[p.name] = n;
        }
        break;
      }
      case "integer": {
        const n = typeof rawVal === "number" ? rawVal
          : typeof rawVal === "string" && rawVal.trim() ? Number(rawVal) : NaN;
        if (!Number.isInteger(n)) {
          errors.push(`"${p.name}" must be an integer (got "${String(rawVal)}")`);
        } else {
          values[p.name] = n;
        }
        break;
      }
      case "boolean": {
        if (typeof rawVal === "boolean") {
          values[p.name] = rawVal;
        } else {
          const v = String(rawVal).trim().toLowerCase();
          if (TRUE_VALUES.has(v)) {
            values[p.name] = true;
          } else if (FALSE_VALUES.has(v)) {
            values[p.name] = false;
          } else {
            errors.push(`"${p.name}" must be true or false (got "${String(rawVal)}")`);
          }
        }
        break;
      }
      case "enum": {
        const allowed = p.enumValues ?? [];
        const strVal = String(rawVal);
        if (allowed.includes(strVal)) {
          values[p.name] = strVal;
        } else {
          errors.push(
            `"${p.name}" must be one of: ${allowed.join(", ")} (got "${strVal}")`,
          );
        }
        break;
      }
      case "array": {
        if (Array.isArray(rawVal)) {
          values[p.name] = rawVal as ParamValue;
        } else if (typeof rawVal === "string") {
          try {
            const parsed: unknown = JSON.parse(rawVal);
            if (Array.isArray(parsed)) {
              values[p.name] = parsed as ParamValue;
            } else {
              errors.push(`"${p.name}" must be a JSON array (got "${rawVal.slice(0, 100)}")`);
            }
          } catch {
            errors.push(`"${p.name}" must be a JSON array (got "${rawVal.slice(0, 100)}")`);
          }
        } else {
          errors.push(`"${p.name}" must be an array (got ${typeof rawVal})`);
        }
        break;
      }
      case "object": {
        if (typeof rawVal === "object" && rawVal !== null && !Array.isArray(rawVal)) {
          values[p.name] = rawVal as ParamValue;
        } else if (typeof rawVal === "string") {
          try {
            const parsed: unknown = JSON.parse(rawVal);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
              values[p.name] = parsed as ParamValue;
            } else {
              errors.push(`"${p.name}" must be a JSON object (got "${rawVal.slice(0, 100)}")`);
            }
          } catch {
            errors.push(`"${p.name}" must be a JSON object (got "${rawVal.slice(0, 100)}")`);
          }
        } else {
          errors.push(`"${p.name}" must be an object (got ${typeof rawVal})`);
        }
        break;
      }
      case "json": {
        if (rawVal === undefined) {
          errors.push(`"${p.name}" must be a JSON value (got undefined)`);
        } else if (typeof rawVal === "number" && !Number.isFinite(rawVal)) {
          errors.push(`"${p.name}" must be a finite JSON number`);
        } else if (
          rawVal === null ||
          typeof rawVal === "string" ||
          typeof rawVal === "number" ||
          typeof rawVal === "boolean" ||
          Array.isArray(rawVal) ||
          typeof rawVal === "object"
        ) {
          values[p.name] = rawVal as ParamValue;
        } else {
          errors.push(`"${p.name}" must be a JSON value (got ${typeof rawVal})`);
        }
        break;
      }
    }
  }

  for (const p of tool.parameters) {
    if (!p.internal && p.required && !Object.hasOwn(values, p.name)) {
      errors.push(`"${p.name}" is required but was not provided`);
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      message:
        `Invalid parameter(s) for "${tool.name}": ${errors.join("; ")}. ` +
        `Re-emit the "${tool.name}" call with corrected values.`,
    };
  }
  return { ok: true, values };
}
