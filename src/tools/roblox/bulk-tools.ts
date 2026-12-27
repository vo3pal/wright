import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import type { UIState } from "../../agent/uiState.js";
import { toToolResult, commandMetadata, formatOperationDetails, parseJsonParam, type EditGuard } from "./helpers.js";
import { normalizePropertyValue, normalizeUiPropertyValues } from "./propertyValues.js";

/** A JSON object that arrived as a string. */
function parseEmbeddedJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text.startsWith("{")) return value;
  try { return JSON.parse(text); } catch { return value; }
}

function nodeClass(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  return [source.class, source.className, source.ClassName, source.type]
    .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0);
}

/**
 * Accept every unambiguous tree shape seen in real runs:
 * a root wrapped in its own name ({"ShopGui": {class...}}), a whole tree sent
 * as a JSON string in `class`, children sent as JSON strings, and children as
 * either an array or an object keyed by name. The canonical output keeps
 * children as an ordered array of nodes, each with a name.
 */
export function unwrapUiTree(value: unknown): unknown {
  let tree = parseEmbeddedJson(value);
  for (let depth = 0; depth < 4 && tree && typeof tree === "object" && !Array.isArray(tree); depth++) {
    const source = tree as Record<string, unknown>;
    const embedded = typeof source.class === "string" ? parseEmbeddedJson(source.class) : undefined;
    if (embedded && typeof embedded === "object" && nodeClass(embedded)) { tree = embedded; continue; }
    const keys = Object.keys(source);
    if (!nodeClass(source) && keys.length === 1 && nodeClass(parseEmbeddedJson(source[keys[0]!]))) {
      const inner = parseEmbeddedJson(source[keys[0]!]) as Record<string, unknown>;
      tree = { name: keys[0], ...inner };
      continue;
    }
    break;
  }
  return tree;
}

/** The trees to build: the root itself, or each child of a classless root. */
function uiTreeRoots(tree: unknown): unknown[] {
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) return [tree];
  const source = tree as Record<string, unknown>;
  if (nodeClass(source)) return [tree];
  const children = source.children ?? (source as Record<string, unknown>)["<children"];
  if (Array.isArray(children) && children.length > 0) return children.map(parseEmbeddedJson);
  if (children && typeof children === "object") {
    return Object.entries(children as Record<string, unknown>).map(([key, child]) => {
      const node = parseEmbeddedJson(child);
      return node && typeof node === "object" && !Array.isArray(node) ? { name: key, ...(node as Record<string, unknown>) } : node;
    });
  }
  return [tree];
}

/** Normalize common model spellings into the plugin's canonical UI-tree shape. */
function normalizeUiTreeNode(input: unknown, fallbackName?: string): unknown {
  const value = parseEmbeddedJson(input);
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const source = value as Record<string, unknown>;
  const className = [source.class, source.className, source.ClassName, source.type]
    .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0);
  const rawProps = source.props && typeof source.props === "object" && !Array.isArray(source.props)
    ? source.props as Record<string, unknown>
    : source.properties && typeof source.properties === "object" && !Array.isArray(source.properties)
      ? source.properties as Record<string, unknown>
      : {};
  const props = normalizeUiPropertyValues(rawProps, className).props;
  if (props.Name === undefined && typeof source.name === "string") props.Name = source.name;
  if (props.Name === undefined && fallbackName) props.Name = fallbackName;

  const rawChildren = source.children;
  let children: unknown[] | undefined;
  if (rawChildren && typeof rawChildren === "object") {
    // Children are an ordered array in the canonical form; an object keyed by
    // name is accepted and keeps its key order.
    // A single node object in place of the list is one child.
    const entries: Array<[string | undefined, unknown]> = Array.isArray(rawChildren)
      ? rawChildren.map((child) => [undefined, parseEmbeddedJson(child)])
      : nodeClass(rawChildren) ? [[undefined, rawChildren]]
      : Object.entries(rawChildren as Record<string, unknown>).map(([key, child]) => [key, parseEmbeddedJson(child)]);
    children = [];
    entries.forEach(([key, child], index) => {
      if (!child || typeof child !== "object" || Array.isArray(child)) {
        // Keep the key so the validation error can name the bad child.
        children!.push(key ? { name: key, value: child } : child);
        return;
      }
      const childRecord = child as Record<string, unknown>;
      const childProps = childRecord.props ?? childRecord.properties;
      const propertyName = childProps && typeof childProps === "object" && !Array.isArray(childProps)
        ? (childProps as Record<string, unknown>).Name : undefined;
      // A child without any name gets one from its class and position.
      const name = [childRecord.name, propertyName, key, childRecord.id]
        .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0)
        ?? `${nodeClass(child) ?? "Node"}${index + 1}`;
      const normalized = normalizeUiTreeNode({ ...childRecord, name }, name) as Record<string, unknown>;
      children!.push(normalized);
    });
  }

  const { children: _ignored, properties: _properties, className: _className, ClassName: _ClassName, type: _type, ...rest } = source;
  return {
    ...rest,
    ...(className ? { class: className } : {}),
    ...(typeof props.Name === "string" ? { name: props.Name } : typeof source.name === "string" ? { name: source.name } : fallbackName ? { name: fallbackName } : {}),
    props,
    ...(children ? { children } : {}),
  };
}

function validateArrayChildNames(value: unknown, path = "tree"): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const children = (value as Record<string, unknown>).children;
  if (Array.isArray(children)) {
    const keys = new Set<string>();
    const instanceNames = new Set<string>();
    for (const [index, child] of children.entries()) {
      if (!child || typeof child !== "object" || Array.isArray(child)) {
        return `${path}.children[${index}] must be a UI node object with class and name, for example {"class":"Frame","name":"Panel"}. Do not nest arrays inside children.`;
      }
      const node = child as Record<string, unknown>;
      const props = node.props ?? node.properties;
      const propertyName = props && typeof props === "object" && !Array.isArray(props)
        ? (props as Record<string, unknown>).Name : undefined;
      // Missing and duplicate names are allowed: Roblox permits duplicate
      // names and unnamed children are named from their class.
      void propertyName; void keys; void instanceNames;
      const nested = validateArrayChildNames(child, `${path}.children[${index}]`);
      if (nested) return nested;
    }
  } else if (children && typeof children === "object") {
    for (const [key, child] of Object.entries(children)) {
      const nested = validateArrayChildNames(child, `${path}.children.${key}`);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Validate the entire nested UI payload before it crosses the Studio bridge.
 * The Studio-side builder intentionally creates nodes as it descends, so a
 * bad grandchild used to surface as a vague Luau error after the root had
 * begun construction. This produces a precise, model-actionable error with
 * no mutation attempt.
 */
function validateUiTreeNode(value: unknown, path = "tree"): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `${path} must be one UI node object, for example {"class":"ScreenGui","name":"MyGui","children":[{"class":"Frame","name":"Header"}]}.`;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.class !== "string" || node.class.trim().length === 0) {
    return `${path}.class must be a non-empty Roblox class name such as "Frame". Each child must itself be a node object; do not use nested arrays or numbered wrapper objects.`;
  }
  if (node.class === "Instance") {
    return `${path}.class cannot be "Instance" because it is abstract. Use a concrete UI class such as "ScreenGui", "Frame", or "TextLabel".`;
  }
  if (node.props !== undefined && (!node.props || typeof node.props !== "object" || Array.isArray(node.props))) {
    return `${path}.props must be an object when provided.`;
  }
  if (node.props) {
    const propertyError = normalizeUiPropertyValues(node.props as Record<string, unknown>, node.class).error;
    if (propertyError) return `${path}.props: ${propertyError}`;
    for (const [property, value] of Object.entries(node.props as Record<string, unknown>)) {
      const error = normalizePropertyValue(property, value).error;
      if (error) return `${path}.props.${property}: ${error}`;
    }
  }
  if (node.children === undefined) return null;
  if (!Array.isArray(node.children)) {
    return `${path}.children must be an array of UI node objects.`;
  }
  for (const [index, child] of node.children.entries()) {
    const label = child && typeof child === "object" && typeof (child as { name?: unknown }).name === "string"
      ? (child as { name: string }).name : String(index);
    const error = validateUiTreeNode(child, `${path}.children[${label}]`);
    if (error) return error;
  }
  return null;
}

/** Keep the provider schema shallow enough for every adapter while making the
 * required class explicit. The host still validates every descendant. */
function uiNodeSchema(depth: number, child = false): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      class: { type: "string", description: "Roblox class, e.g. ScreenGui, Frame, TextLabel" },
      name: { type: "string", description: "Instance name; required for each child" },
      props: { type: "object", description: "Roblox properties including Name" },
      children: depth > 0
        ? { type: "array", items: uiNodeSchema(depth - 1, true) }
        // The schema spells out a few levels; deeper nodes have the same shape. Without `children` here, Gemini read the
        // schema as a depth limit and spent a long reply working around it (Antigravity run of 2026-12-02).
        : { type: "array", items: { type: "object", properties: { class: { type: "string" }, name: { type: "string" }, props: { type: "object" }, children: { type: "array", description: "Deeper nodes, same shape; nest as deep as needed", items: { type: "object" } } }, required: ["class", "name"] } },
    },
    required: child ? ["class", "name"] : ["class"],
  };
}

const BATCH_TOOLS = new Set([
  "create_instance", "set_property", "reparent_instance", "delete_instance",
  "create_ui_tree",
]);

const MAX_BATCH_OPS = 200;

/**
 * Fill in what a batch op can only mean one thing for: a missing or numeric
 * id, a numeric `after`, and a missing tool that the params identify.
 */
export function normalizeBatchOps(value: unknown): unknown {
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return value; } }
  if (!Array.isArray(value)) return value;
  const used = new Set<string>();
  for (const raw of value) {
    const id = raw && typeof raw === "object" ? (raw as Record<string, unknown>).id : undefined;
    if ((typeof id === "string" && id.trim()) || typeof id === "number") used.add(String(id));
  }
  let next = 1;
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const op = { ...(raw as Record<string, unknown>) };
    if (typeof op.id === "number") op.id = String(op.id);
    if (typeof op.id !== "string" || !op.id.trim()) {
      while (used.has(`op${next}`)) next++;
      op.id = `op${next}`;
      used.add(op.id as string);
    }
    if (typeof op.after === "number") op.after = String(op.after);
    op.params = parseEmbeddedJson(op.params);
    if (op.tool === undefined && op.params && typeof op.params === "object") {
      const params = op.params as Record<string, unknown>;
      if (params.className && params.parentPath) op.tool = "create_instance";
      else if (params.path && params.property) op.tool = "set_property";
      else if (params.path && params.newParentPath) op.tool = "reparent_instance";
      else if (params.tree) op.tool = "create_ui_tree";
    }
    if (op.tool === "create_ui_tree" && op.params && typeof op.params === "object") {
      op.params = { ...(op.params as Record<string, unknown>), tree: unwrapUiTree((op.params as Record<string, unknown>).tree) };
    }
    return op;
  });
}

function validateBatchOps(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BATCH_OPS) {
    return `ops must contain 1 to ${MAX_BATCH_OPS} operations; split larger work into several batch_ops calls.`;
  }
  const ids = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const label = `ops[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `${label} must be an object.`;
    const op = raw as Record<string, unknown>;
    if (typeof op.id !== "string" || !op.id.trim()) return `${label}.id must be a non-empty string.`;
    if (ids.has(op.id)) return `${label}.id duplicates "${op.id}".`;
    ids.add(op.id);
    if (typeof op.tool !== "string" || !BATCH_TOOLS.has(op.tool)) {
      if (["create_script", "write_script", "patch_script"].includes(String(op.tool))) {
        return `${label}.tool cannot edit scripts inside batch_ops. Use the individual script tool so Studio's target and final source can be verified.`;
      }
      return `${label}.tool must be a supported mutation tool: ${[...BATCH_TOOLS].join(", ")}.`;
    }
    if (!op.params || typeof op.params !== "object" || Array.isArray(op.params)) {
      return `${label}.params must be an object of parameters for ${op.tool}.`;
    }
    if (op.after !== undefined && (typeof op.after !== "string" || !op.after.trim())) {
      return `${label}.after must be an operation id string.`;
    }
    const params = op.params as Record<string, unknown>;
    if (op.tool === "set_property" && params.property === "Source") {
      return `${label}.params.property cannot be Source. Use write_script or patch_script.`;
    }
    if (op.tool === "set_property") {
      const error = normalizePropertyValue(String(params.property), params.value).error;
      if (error) return `${label}.params.value: ${error}`;
    }
    if (op.tool === "create_instance" && params.properties && typeof params.properties === "object" &&
      "Source" in params.properties) {
      return `${label}.params.properties cannot include Source. Use create_script.`;
    }
    if (op.tool === "create_instance" && params.properties && typeof params.properties === "object" && !Array.isArray(params.properties)) {
      const error = normalizeUiPropertyValues(params.properties as Record<string, unknown>, String(params.className)).error;
      if (error) return `${label}.params.properties: ${error}`;
    }
    const required: Record<string, string[]> = {
      create_instance: ["className", "parentPath"],
      set_property: ["path", "property", "value"],
      reparent_instance: ["path", "newParentPath"],
      delete_instance: ["path"],
      create_script: ["parentPath", "name", "scriptType"],
      write_script: ["path", "source"],
      patch_script: ["path"],
      create_ui_tree: ["tree"],
    };
    for (const field of required[op.tool] ?? []) {
      if (!(field in params) || params[field] === undefined ||
        (field !== "value" && field !== "source" &&
          (params[field] === null || (typeof params[field] === "string" && !params[field].trim())))) {
        return `${label}.params.${field} is required for ${op.tool}.`;
      }
    }
    if (op.tool === "patch_script" && !("patches" in params) && !("old" in params && "new" in params)) {
      return `${label}.params needs patches or both old and new for patch_script.`;
    }
    if (op.tool === "create_ui_tree") {
      const parsed = parseJsonParam(unwrapUiTree(params.tree), "tree");
      if (!parsed.ok) return `${label}: ${parsed.error}`;
      const treeError = validateArrayChildNames(parsed.value) ?? validateUiTreeNode(normalizeUiTreeNode(parsed.value));
      if (treeError) return `${label}: ${treeError}`;
    }

  }
  return null;
}

export function createBulkTools(
  bridge: StudioTarget,
  uiState: UIState | undefined,
  guardEditMode: EditGuard,
): Tool[] {
  const dispatch = (
    command: string,
    params: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) => bridge.dispatch(command, params, {
    signal: context?.signal,
    operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
  });

  const createUiTree: Tool = {
    name: "create_ui_tree",
    description:
      "Build a small static UI from a JSON tree in one undo step. Nodes have class, name, props and children; each child is a node, " +
      "never an array or numbered wrapper. Use Scale only: [xScale,0,yScale,0] for UDim2, [scale,0] for UDim. Use #RRGGBB or {rgb:[255,0,0]} for colors, enum names for Font. " +
      "Use UIStroke.Color, TextLabel.TextColor3 or Frame.BackgroundColor3, not a generic Color3 property. " +
      "Prefer run_luau for large or detailed UI. If using trees, keep each call under about 80 nodes and attach later panels with parentPath.",
    parameters: [
      {
        name: "parentPath",
        description: "Dot path of the parent instance (default: StarterGui).",
        required: false,
        type: "string",
      },
      {
        name: "tree",
        description:
          'One JSON node object. Example: {"class":"ScreenGui","name":"MyGui","props":{"ResetOnSpawn":false},' +
          '"children":[{"name":"Header","class":"Frame","props":{"Size":[1,0,0.1,0]}}]}. ' +
          'Each children entry is an object with class and name. Set each GuiObject Size explicitly as [xScale,0,yScale,0], never {item:[...]}.',
        required: true,
        type: "object",
        schema: uiNodeSchema(2),
      },
    ],
    example:
      '{ "parentPath": "StarterGui", "tree": { "class": "ScreenGui", "props": { "Name": "ShopUI", "ResetOnSpawn": false }, "children": [{ "name": "Background", "class": "Frame", "props": { "Size": [1,0,1,0] }, "children": [{ "name": "Title", "class": "TextLabel", "props": { "Size": [1,0,0.1,0], "Text": "Shop" } }] }] } }',
    validate: (p) => {
      const parsed = parseJsonParam(unwrapUiTree(p.tree), "tree");
      if (!parsed.ok) return parsed.error;
      const roots = uiTreeRoots(parsed.value);
      for (const root of roots) {
        const error = validateArrayChildNames(root) ?? validateUiTreeNode(normalizeUiTreeNode(root));
        if (error) return error;
      }
      return null;
    },
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const parsed = parseJsonParam(unwrapUiTree(p.tree), "tree");
      if (!parsed.ok) return { ok: false, error: parsed.error };
      const roots = uiTreeRoots(parsed.value);
      for (const root of roots) {
        const nameError = validateArrayChildNames(root);
        if (nameError) return { ok: false, code: "invalid_ui_tree", error: nameError };
        const treeError = validateUiTreeNode(normalizeUiTreeNode(root));
        if (treeError) return { ok: false, code: "invalid_ui_tree", error: treeError };
      }
      // A classless root with children means "add these under parentPath":
      // build every child in one undo step through batch_ops.
      if (roots.length !== 1 || roots[0] !== parsed.value) {
        const r = await dispatch("batch_ops", { ops: roots.map((root, index) => ({
          id: `ui${index + 1}`, tool: "create_ui_tree",
          params: { tree: normalizeUiTreeNode(root), parentPath: p.parentPath ?? "StarterGui" },
        })) }, context);
        return toToolResult(r, (d) => (d as { display?: string })?.display ?? `Created ${roots.length} UI trees under ${String(p.parentPath ?? "StarterGui")}.`);
      }
      const tree = normalizeUiTreeNode(parsed.value);

      const r = await dispatch("create_ui_tree", {
        tree,
        parentPath: p.parentPath ?? "StarterGui",
      }, context);
      if (!r.success) {
        return toToolResult(r, (d) => {
          const obj = d as { path?: string; instanceCount?: number; display?: string };
          return obj?.display ?? `Created UI tree at ${obj?.path ?? "unknown"} (${obj?.instanceCount ?? 0} instances).`;
        });
      }
      const uiData = r.data as { path?: string; instanceCount?: number; display?: string };
      if (uiData?.path) {
        const treeName = uiData.path.split(".").pop() ?? uiData.path;
        uiState?.addGui(treeName, uiData.path, uiData.instanceCount ?? 0);
      }
      return {
        ok: true,
        display: `${uiData?.display ?? `Created UI tree at ${uiData?.path ?? "unknown"} (${uiData?.instanceCount ?? 0} instances).`}${formatOperationDetails(r)}`,
        data: r.data,
        operation: commandMetadata(r),
      };
    },
  };

  const batchOps: Tool = {
    name: "batch_ops",
    description:
      "Execute multiple tool operations in a single call. Operations run in " +
      "dependency order inside one undo recording. Each op has `id` (optional), `tool` " +
      "(command name), `params` (object of tool parameters), and optional `after` " +
      "(id of dependency). Script edits must use their individual verified tools. Use $id references in parameter values (e.g. " +
      '"parentPath": "$1"). All ops succeed or all roll back. Max 200 ops.',
    parameters: [
      {
        name: "ops",
        description:
          'Native JSON array of ops, e.g. [{"id":"1","tool":"create_instance","params":{"className":"Folder","parentPath":"Workspace","properties":{"Name":"NPCs"}}},{"id":"2","tool":"create_instance","after":"1","params":{"className":"Model","parentPath":"$1","properties":{"Name":"Guard"}}}]',
        required: true,
        type: "array",
        schema: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              tool: { type: "string", enum: [...BATCH_TOOLS] },
              params: { type: "object" },
              after: { type: "string" },
            },
            required: ["tool", "params"],
          },
        },
      },
    ],
    example:
      '{ "ops": [{ "id": "1", "tool": "create_instance", "params": { "className": "Folder", "parentPath": "Workspace", "properties": { "Name": "NPCs" } } }, { "id": "2", "tool": "create_instance", "after": "1", "params": { "className": "Model", "parentPath": "$1", "properties": { "Name": "Guard" } } }] }',
    validate: (p) => validateBatchOps(normalizeBatchOps(p.ops)),
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      let ops: unknown;
      const opsRaw = normalizeBatchOps((p as Record<string, unknown>).ops);
      if (typeof opsRaw === "string") {
        try {
          ops = JSON.parse(opsRaw);
        } catch {
          return { ok: false, error: "Invalid ops: not valid JSON." };
        }
      } else if (Array.isArray(opsRaw)) {
        ops = opsRaw;
      } else {
        return { ok: false, error: "batch_ops requires an \"ops\" array parameter." };
      }
      if (!Array.isArray(ops) || ops.length === 0) {
        return { ok: false, error: "batch_ops requires at least one op." };
      }
      const opsError = validateBatchOps(ops);
      if (opsError) return { ok: false, code: "invalid_batch_ops", error: opsError };

      const normalizedOps = ops.map((raw) => {
        const op = raw as { tool: string; params: Record<string, unknown> };
        if (op.tool === "set_property") return { ...op, params: {
          ...op.params,
          value: normalizePropertyValue(String(op.params.property), op.params.value).value,
        } };
        if (op.tool === "create_ui_tree") return { ...op, params: {
          ...op.params,
          tree: normalizeUiTreeNode(unwrapUiTree(op.params.tree)),
        } };
        if (op.tool === "create_instance" && op.params.properties && typeof op.params.properties === "object") return {
          ...op, params: { ...op.params, properties: normalizeUiPropertyValues(op.params.properties as Record<string, unknown>, String(op.params.className)).props },
        };
        return op;
      });
      const r = await dispatch("batch_ops", { ops: normalizedOps }, context);
      if (r.success) {
        const bData = r.data as { creations?: Array<{ path: string; className: string }> };
        if (bData?.creations && bData.creations.length > 0) {
          uiState?.addBatchCreations(bData.creations);
        }
      }
      return toToolResult(r, (d) => {
        const obj = d as { display?: string; successCount?: number; totalCount?: number };
        return obj?.display ?? `Batch: ${obj?.successCount ?? 0}/${obj?.totalCount ?? 0} operations completed.`;
      });
    },
  };

  return [createUiTree, batchOps];
}
