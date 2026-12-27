import type { ToolCallState } from "@/state/turnReducer";

/** Use Studio's class when available, so inspection rows show the same icon as Explorer. */
export function inspectionClass(
  call: ToolCallState,
  referenceClasses?: ReadonlyMap<string, string>,
): string | undefined {
  const result = call.result?.data;
  const data = result && typeof result === "object" && !Array.isArray(result)
    ? result as Record<string, unknown>
    : undefined;
  const path = typeof call.params.path === "string" && call.params.path.trim()
    ? call.params.path
    : typeof data?.path === "string" ? data.path : undefined;
  const resultClass = typeof data?.className === "string"
    ? data.className
    : typeof data?.class === "string" ? data.class : undefined;
  const knownClass = resultClass ?? (path ? referenceClasses?.get(path) : undefined);

  if (call.name === "scan_script" || call.name === "scan_scripts") return "ScriptDebugger";
  if (call.name === "get_studio_mode") return "Studio";

  if (call.name === "read_script") {
    return knownClass === "Script" || knownClass === "LocalScript" || knownClass === "ModuleScript"
      ? knownClass
      : "ScriptContext";
  }
  if (call.name === "get_tree" || call.name === "get_children" ||
      call.name === "get_properties" || call.name === "get_properties_tree") {
    if (knownClass === "Instance") return undefined;
    return knownClass ?? (!path && (call.name === "get_tree" || call.name === "get_children") ? "Workspace" : undefined);
  }
  return undefined;
}
