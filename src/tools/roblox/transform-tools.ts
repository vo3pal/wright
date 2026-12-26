import type { Tool } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { toToolResult, type EditGuard } from "./helpers.js";

const vector = { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 };
export function createTransformTools(bridge: StudioTarget, guard: EditGuard): Tool[] {
  return [{
    name: "transform_instance",
    description: "Move or orient a Part or Model using its pivot. Position is in studs and rotation is Euler degrees [pitch X, yaw Y, roll Z], using Roblox YXZ orientation. World mode sets absolute values; local mode applies offsets relative to the current pivot. Use lookAt (a WORLD point) to face a target without computing angles. Roblox forward is local -Z. Omitted components preserve the current transform. Returns the actual position, orientation, forward and up vectors; no CFrame matrix needed.",
    example: '{"path":"Workspace.Guard","lookAt":[0,5,-20]}',
    parameters: [
      { name: "path", type: "string", required: true, description: "Exact Part or Model path." },
      { name: "position", type: "array", schema: vector, required: false, description: "[x,y,z] studs. World: absolute position. Local: translation offset." },
      { name: "rotation", type: "array", schema: vector, required: false, description: "[pitch,yaw,roll] DEGREES. World: absolute orientation. Local: rotation offset." },
      { name: "lookAt", type: "array", schema: vector, required: false, description: "World point to face; mutually exclusive with rotation." },
      { name: "up", type: "array", schema: vector, required: false, description: "Optional up direction for lookAt; default world [0,1,0]." },
      { name: "space", type: "enum", enumValues: ["world", "local"], required: false, description: "Default world. Changes the interpretation of position/rotation; lookAt always uses a world point." },
    ],
    validate: (p) => {
      if (p.rotation != null && p.lookAt != null) return "Choose rotation OR lookAt, not both.";
      if (p.position == null && p.rotation == null && p.lookAt == null) return "Provide position, rotation, or lookAt.";
      if (p.up != null && p.lookAt == null) return "up is only used with lookAt.";
      for (const key of ["position", "rotation", "lookAt", "up"]) {
        const value = p[key];
        if (value != null && (!Array.isArray(value) || value.length !== 3 || value.some((v) => typeof v !== "number" || !Number.isFinite(v)))) return `${key} requires exactly three finite numbers.`;
      }
      return null;
    },
    execute: async (p, context) => {
      const rejected = await guard(context?.signal); if (rejected) return rejected;
      const result = await bridge.dispatch("transform_instance", p, {
        signal: context?.signal, operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
      });
      return toToolResult(result, (data) => `Transform applied to ${p.path}: ${JSON.stringify((data as {transform?: unknown} | undefined)?.transform ?? {})}`);
    },
  }];
}
