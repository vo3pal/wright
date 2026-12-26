--!strict
-- A curated set of properties to expose per class for the agent's context.
-- Falls back to a generic set when a class is not listed. This keeps the
-- property payload small and relevant (vs. a full API dump).

-- Shared GUI bases, composed below so each 2D GUI class exposes its layout
-- properties plus its type-specific ones. This is what lets the agent read the
-- full visual state of existing UI in a single get_properties call instead of
-- probing Position/Size/Color one at a time via run_code.
local GUI_OBJECT = {
	"Name", "ClassName", "Visible", "Position", "Size", "AnchorPoint",
	"Rotation", "BackgroundColor3", "BackgroundTransparency", "BorderSizePixel",
	"BorderColor3", "ZIndex", "LayoutOrder", "ClipsDescendants", "AutomaticSize",
}

local TEXT_PROPS = {
	"Text", "TextColor3", "TextSize", "Font", "TextWrapped", "TextScaled",
	"TextXAlignment", "TextYAlignment", "TextTransparency", "RichText",
	"TextStrokeColor3", "TextStrokeTransparency", "TextTruncate", "LineHeight",
}

local IMAGE_PROPS = {
	"Image", "ImageColor3", "ImageTransparency", "ScaleType", "SliceCenter",
	"ImageRectOffset", "ImageRectSize", "TileSize",
}

-- Concatenate property lists into a fresh array.
local function compose(...: { string }): { string }
	local out: { string } = {}
	for _, list in { ... } do
		for _, p in list do
			table.insert(out, p)
		end
	end
	return out
end

local SCHEMA: { [string]: { string } } = {
	BasePart = {
		"Name", "ClassName", "Position", "Size", "Orientation", "CFrame",
		"Anchored", "CanCollide", "CastShadow", "Color", "Material",
		"Transparency", "Reflectance", "Shape",
	},
	Part = {
		"Name", "ClassName", "Position", "Size", "Orientation",
		"Anchored", "CanCollide", "Color", "Material", "Transparency", "Shape",
	},
	MeshPart = {
		"Name", "ClassName", "Position", "Size", "Anchored", "CanCollide",
		"Color", "Material", "Transparency", "MeshId", "TextureID",
	},
	Model = { "Name", "ClassName", "PrimaryPart" },
	Folder = { "Name", "ClassName" },
	Script = { "Name", "ClassName", "Enabled", "RunContext" },
	LocalScript = { "Name", "ClassName", "Enabled" },
	ModuleScript = { "Name", "ClassName" },
	Humanoid = {
		"Name", "ClassName", "Health", "MaxHealth", "WalkSpeed", "JumpPower",
		"JumpHeight", "HipHeight", "AutoRotate",
	},
	Decal = { "Name", "ClassName", "Texture", "Transparency", "Face" },
	PointLight = { "Name", "ClassName", "Brightness", "Color", "Range" },
	SpotLight = { "Name", "ClassName", "Brightness", "Color", "Range", "Angle" },
	Sound = { "Name", "ClassName", "SoundId", "Volume", "Looped", "Playing" },
	ProximityPrompt = {
		"Name", "ClassName", "ActionText", "ObjectText", "HoldDuration",
		"MaxActivationDistance",
	},
	Attachment = { "Name", "ClassName", "Position", "Orientation" },

	-- ── GUI: screens & containers ─────────────────────────────────────────────
	ScreenGui = {
		"Name", "ClassName", "Enabled", "IgnoreGuiInset", "ResetOnSpawn",
		"DisplayOrder", "ZIndexBehavior",
	},
	BillboardGui = {
		"Name", "ClassName", "Enabled", "Active", "Size", "StudsOffset",
		"AlwaysOnTop", "MaxDistance", "LightInfluence", "Adornee",
	},
	SurfaceGui = {
		"Name", "ClassName", "Enabled", "Active", "Face", "CanvasSize",
		"LightInfluence", "AlwaysOnTop", "Adornee",
	},
	Frame = GUI_OBJECT,
	ScrollingFrame = compose(GUI_OBJECT, {
		"CanvasSize", "CanvasPosition", "ScrollBarThickness", "ScrollingDirection",
		"AutomaticCanvasSize", "ScrollBarImageColor3", "ElasticBehavior",
	}),
	ViewportFrame = compose(GUI_OBJECT, { "CurrentCamera", "Ambient", "LightColor" }),
	CanvasGroup = compose(GUI_OBJECT, { "GroupColor3", "GroupTransparency" }),

	-- ── GUI: text & image ─────────────────────────────────────────────────────
	TextLabel = compose(GUI_OBJECT, TEXT_PROPS),
	TextButton = compose(GUI_OBJECT, TEXT_PROPS, { "AutoButtonColor", "Active", "Modal" }),
	TextBox = compose(GUI_OBJECT, TEXT_PROPS, {
		"PlaceholderText", "PlaceholderColor3", "ClearTextOnFocus", "MultiLine", "TextEditable",
	}),
	ImageLabel = compose(GUI_OBJECT, IMAGE_PROPS),
	ImageButton = compose(GUI_OBJECT, IMAGE_PROPS, { "AutoButtonColor", "Active", "Modal" }),

	-- ── GUI: UI modifiers, layouts & constraints ──────────────────────────────
	UICorner = { "Name", "ClassName", "CornerRadius" },
	UIStroke = {
		"Name", "ClassName", "Color", "Thickness", "Transparency",
		"ApplyStrokeMode", "LineJoinMode", "Enabled",
	},
	UIGradient = {
		"Name", "ClassName", "Color", "Transparency", "Offset", "Rotation", "Enabled",
	},
	UIPadding = {
		"Name", "ClassName", "PaddingTop", "PaddingBottom", "PaddingLeft", "PaddingRight",
	},
	UIListLayout = {
		"Name", "ClassName", "FillDirection", "HorizontalAlignment", "VerticalAlignment",
		"SortOrder", "Padding", "Wraps", "ItemLineAlignment",
	},
	UIGridLayout = {
		"Name", "ClassName", "CellSize", "CellPadding", "FillDirection", "SortOrder",
		"StartCorner", "HorizontalAlignment", "VerticalAlignment", "FillDirectionMaxCells",
	},
	UIPageLayout = {
		"Name", "ClassName", "FillDirection", "SortOrder", "Padding", "Circular", "Animated",
	},
	UITableLayout = {
		"Name", "ClassName", "FillDirection", "SortOrder", "Padding", "FillEmptySpaceColumns", "FillEmptySpaceRows",
	},
	UIAspectRatioConstraint = {
		"Name", "ClassName", "AspectRatio", "AspectType", "DominantAxis",
	},
	UISizeConstraint = { "Name", "ClassName", "MinSize", "MaxSize" },
	UITextSizeConstraint = { "Name", "ClassName", "MinTextSize", "MaxTextSize" },
	UIScale = { "Name", "ClassName", "Scale" },
}

local GENERIC = { "Name", "ClassName" }

local PropertySchema = {}

-- Return the property list for a class, walking common base classes.
function PropertySchema.forInstance(inst: Instance): { string }
	local exact = SCHEMA[inst.ClassName]
	if exact then
		return exact
	end
	if inst:IsA("BasePart") then
		return SCHEMA.BasePart
	end
	if inst:IsA("LuaSourceContainer") then
		return SCHEMA.ModuleScript
	end
	-- Any unlisted 2D GUI element (e.g. a subclass) still gets the full visual
	-- property set so the agent can read existing UI without probing run_code.
	if inst:IsA("GuiObject") then
		return GUI_OBJECT
	end
	return GENERIC
end

return PropertySchema
