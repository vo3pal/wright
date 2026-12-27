/** Normalize only unambiguous JSON forms before they reach the Luau serializer. */
const DIMENSION_PROPERTIES = new Set(["Size", "Position", "CanvasSize"]);
const COLOR_PROPERTY_CLASSES = new Set(["UIStroke", "Part", "MeshPart", "WedgePart", "CornerWedgePart", "TrussPart", "UnionOperation", "NegateOperation", "Seat", "VehicleSeat", "SpawnLocation", "PointLight", "SpotLight", "SurfaceLight"]);
const GUI_COLOR_PROPERTIES: Record<string, string[]> = {
  Frame: ["BackgroundColor3", "BorderColor3"], ScrollingFrame: ["BackgroundColor3", "BorderColor3", "ScrollBarImageColor3"],
  TextLabel: ["TextColor3", "BackgroundColor3", "BorderColor3", "TextStrokeColor3"],
  TextButton: ["TextColor3", "BackgroundColor3", "BorderColor3", "TextStrokeColor3"],
  TextBox: ["TextColor3", "BackgroundColor3", "BorderColor3", "PlaceholderColor3", "TextStrokeColor3"],
  ImageLabel: ["ImageColor3", "BackgroundColor3", "BorderColor3"], ImageButton: ["ImageColor3", "BackgroundColor3", "BorderColor3"],
  CanvasGroup: ["GroupColor3", "BackgroundColor3", "BorderColor3"], ViewportFrame: ["BackgroundColor3", "BorderColor3", "Ambient", "LightColor"],
  Highlight: ["FillColor", "OutlineColor"],
};

/** Correct only a known, unambiguous name. Decal/Texture really have Color3.
 * Unknown classes and existing targets are resolved against the live engine. */
export function normalizeColorPropertyName(property: string, className?: string): { property: string; error?: string } {
  if (property !== "Color3" || !className) return {property};
  if (COLOR_PROPERTY_CLASSES.has(className)) return {property: "Color"};
  if (className === "UIGradient") return {property, error: "UIGradient uses Color (a ColorSequence), not a Color3 property. Use Color:[{color:\"#FF0000\",time:0},{color:\"#0000FF\",time:1}]."};
  const candidates = GUI_COLOR_PROPERTIES[className];
  return candidates ? {property, error: `${className} has no Color3 property. Color3 is the value type; choose ${candidates.join(", ")} explicitly and use #RRGGBB or {rgb:[r,g,b]}.`} : {property};
}

/**
 * Undo the wrappers and stringification models add around values: nested
 * {"item": ...} wrappers, arrays of numeric strings, and {x,y,z} / {r,g,b}
 * objects without a __type tag. Only forms with one possible meaning change.
 */
export function loosenValue(raw: unknown): unknown {
  let value = raw;
  for (let depth = 0; depth < 8; depth++) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (keys.length === 1 && keys[0] === "item") { value = (value as { item: unknown }).item; continue; }
    }
    break;
  }
  const numeric = (part: unknown) => typeof part === "number" ? part
    : typeof part === "string" && part.trim() !== "" && Number.isFinite(Number(part)) ? Number(part) : undefined;
  if (Array.isArray(value) && value.length >= 2 && value.length <= 4) {
    const numbers = value.map(numeric);
    if (numbers.every((part) => part !== undefined)) return numbers;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const pick = (...names: string[]) => names.map((name) => object[name] ?? object[name.toUpperCase()]).map(numeric);
    const keys = Object.keys(object).filter((key) => key !== "__type");
    if (object.__type === undefined || object.__type === "Vector3" || object.__type === "Vector2") {
      const xyz = pick("x", "y", "z");
      if (keys.length === 3 && xyz.every((part) => part !== undefined)) return object.__type === undefined ? xyz : { __type: object.__type, x: xyz[0], y: xyz[1], z: xyz[2] };
      const xy = pick("x", "y");
      if (keys.length === 2 && xy.every((part) => part !== undefined)) return object.__type === undefined ? xy : { __type: object.__type, x: xy[0], y: xy[1] };
    }
    if (object.__type === undefined || object.__type === "Color3") {
      const rgb = pick("r", "g", "b");
      if (keys.length === 3 && rgb.every((part) => part !== undefined)) {
        const channels = rgb as number[];
        const scale = channels.some((part) => part > 1) ? 255 : 1;
        return { __type: "Color3", r: channels[0]! / scale, g: channels[1]! / scale, b: channels[2]! / scale };
      }
    }
  }
  return value;
}

export function normalizePropertyValue(property: string, input: unknown): { value: unknown; error?: string } {
  const raw = loosenValue(input);
  if (property === "Color" || property.endsWith("Color3")) {
    const rgb = typeof raw === "string" && /^#[\da-f]{6}$/i.test(raw)
      ? [1, 3, 5].map((offset) => parseInt(raw.slice(offset, offset + 2), 16))
      : raw && typeof raw === "object" && !Array.isArray(raw) && "rgb" in raw
        ? (raw as { rgb: unknown }).rgb : null;
    if (rgb !== null) {
      if (!Array.isArray(rgb) || rgb.length !== 3 || rgb.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 255)) {
        return { value: raw, error: `${property}: use #RRGGBB or {rgb:[r,g,b]} with three channels from 0 to 255.` };
      }
      return { value: { __type: "Color3", r: rgb[0] / 255, g: rgb[1] / 255, b: rgb[2] / 255 } };
    }
    if (typeof raw === "string" && raw.startsWith("#")) return { value: raw, error: `${property}: hex color must be #RRGGBB.` };
  }
  if (!DIMENSION_PROPERTIES.has(property)) return { value: raw };
  const value = raw;
  if (Array.isArray(value)) {
    if (![2, 3, 4].includes(value.length) || (property === "CanvasSize" && value.length === 3)) {
      return { value, error: `${property} must be [xScale,xOffset,yScale,yOffset] for UI, or [x,y,z] for a 3D object.` };
    }
    const numbers = value.map((part) => typeof part === "number" ? part :
      typeof part === "string" && part.trim() !== "" ? Number(part) : NaN);
    if (numbers.some((part) => !Number.isFinite(part))) {
      return { value, error: `${property} array entries must be finite numbers; use [1,0,1,0], not named or nonnumeric values.` };
    }
    return { value: numbers };
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (typeof object.__type === "string") return { value };
  }
  return { value, error: `${property} expects a numeric array: [1,0,1,0] for UDim2 or [4,1,2] for Vector3. Do not wrap it in an object except {"item":[...]}.` };
}

export function normalizeUiPropertyValues(props: Record<string, unknown>, className?: string): { props: Record<string, unknown>; error?: string } {
  const result: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(props)) {
    const name = normalizeColorPropertyName(key, className);
    if (name.error) return {props: {...props}, error: name.error};
    if (Object.hasOwn(result, name.property) || (name.property !== key && Object.hasOwn(props, name.property))) {
      return {props: {...props}, error: `${className ?? "Instance"}: ${key} and ${name.property} target the same property. Specify only ${name.property}.`};
    }
    const normalized = normalizePropertyValue(name.property, raw);
    if (normalized.error) return { props: {...props}, error: normalized.error };
    result[name.property] = normalized.value;
  }
  return { props: result };
}
