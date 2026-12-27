import { strict as assert } from "node:assert";
import { normalizePropertyValue, normalizeUiPropertyValues } from "./propertyValues.js";

assert.deepEqual(normalizePropertyValue("Size", { item: ["1", "0", "1", "0"] }), { value: [1, 0, 1, 0] });
assert.deepEqual(normalizePropertyValue("Position", ["0", "4", "0", "8"]), { value: [0, 4, 0, 8] });
assert.deepEqual(normalizePropertyValue("Size", [4, 1, 2]), { value: [4, 1, 2] });
assert.ok(normalizePropertyValue("Size", { item: ["no", "0", "1", "0"] }).error);
assert.ok(normalizePropertyValue("Size", { item: [1, 0], extra: true }).error);
const original = {Color3: "#FF8000", Thickness: 2};
const orange = {__type: "Color3", r: 1, g: 128/255, b: 0};
for (const className of ["UIStroke", "Part", "MeshPart", "PointLight"]) {
  assert.deepEqual(normalizeUiPropertyValues(original, className), {props: {Color: orange, Thickness: 2}});
}
assert.deepEqual(original, {Color3: "#FF8000", Thickness: 2}, "normalization must preserve the caller's map");
for (const className of ["Decal", "Texture"]) {
  assert.deepEqual(normalizeUiPropertyValues({Color3: "#FF8000"}, className), {props: {Color3: orange}});
}
assert.match(normalizeUiPropertyValues({Color3: "#FF8000"}, "TextLabel").error ?? "", /TextColor3.*BackgroundColor3/);
assert.match(normalizeUiPropertyValues({Color3: "#FF8000"}, "UIGradient").error ?? "", /ColorSequence/);
for (const props of [{Color: "#FFFFFF", Color3: "#000000"}, {Color3: "#000000", Color: "#FFFFFF"}]) {
  assert.match(normalizeUiPropertyValues(props, "UIStroke").error ?? "", /target the same property/);
}
console.log("property name and value normalization passed");
