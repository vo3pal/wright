-- Run with Lune from the repository root. No Studio session is accessed.
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local roblox = require("@lune/roblox")
local serde = require("@lune/serde")
local task = require("@lune/task")
-- CommandRouter requires every tool module when it loads. The ones these
-- tests never call are stood in for here, so a new module does not break them.
local ROUTER_STANDINS = {
	ProfileTools = {},
	LuauTools = {}, CaptureTools = {}, InputTools = {}, ModuleTools = {}, LayoutCheck = {},
	RuntimeBridge = { isServer = function() return false end, isClient = function() return false end, start = function() end },
	RevertStore = { tokenOf = function() return "test-token" end, find = function() return nil end, target = function(inst) return { token = "test-token", path = inst.Name, className = inst.ClassName } end, hold = function() end, isHeld = function() return false end, release = function() end },
	RevertTools = { run = function() return { success = false, error = "revert_changes is not loaded in this fixture." } end },
}
local function loadModuleWithEnvironment(name, dependencies, game, workspaceOverride)
	local environment = table.clone(roblox)
	-- Lune 0.10.5 lookAt points +Z at the target, unlike Roblox's -Z.
	-- Supply the documented basis using its vector/matrix primitives.
	environment.CFrame = setmetatable({ lookAt = function(position, point, up)
		local forward = (point-position).Unit
		local right = forward:Cross(up).Unit
		return roblox.CFrame.fromMatrix(position, right, right:Cross(forward), -forward)
	end }, { __index = roblox.CFrame })
	environment.script = { Parent = setmetatable({}, { __index = function(_, key) return key end }) }
	environment.require = function(key)
		-- Undo recordings go through the real Recording module unless a test supplies one.
		if key == "Recording" and not dependencies.Recording then
			return loadModuleWithEnvironment("Recording", { Config = { GROUP_RUN_UNDO = true } }, game, workspaceOverride)
		end
		return assert(dependencies[key] or ROUTER_STANDINS[key], key)
	end
	environment.game = game
  environment.workspace = workspaceOverride
  environment.task = task
	local loaded = luau.load(fs.readFile("plugin/src/" .. name .. ".luau"), {
		debugName = name,
		environment = environment,
	})()
	return loaded, environment
end
local function loadModule(name, dependencies, game, workspaceOverride)
	local loaded = loadModuleWithEnvironment(name, dependencies, game, workspaceOverride)
	return loaded
end
-- Use the real Luau resolver and only methods actually supplied by Roblox.
-- A JS mock decoder must not conceal calls to nonexistent HttpService APIs.
local pathWorkspace = roblox.Instance.new("Folder")
pathWorkspace.Name = "Workspace"
local pathServices = {Workspace = pathWorkspace}
for _, name in {"Players", "Lighting", "ReplicatedFirst", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer", "SoundService", "Teams"} do
  local service = roblox.Instance.new("Folder")
  service.Name = name
  pathServices[name] = service
end
pathServices.HttpService = {
  UrlEncode = function(_, value)
    return (value:gsub("[^%w%-_%.~]", function(char) return string.format("%%%02X", string.byte(char)) end))
  end,
}
local pathGame = {GetService = function(_, name) return assert(pathServices[name], "Unknown service") end}
local paths = loadModule("PathResolver", {}, pathGame, pathWorkspace)
local firstFolder = roblox.Instance.new("Folder")
firstFolder.Name = "MultiTest"
firstFolder.Parent = pathWorkspace
local secondFolder = roblox.Instance.new("Folder")
secondFolder.Name = "MultiTest"
secondFolder.Parent = pathWorkspace
local secondPath = paths.toPath(secondFolder)
assert(secondPath == "/Workspace/2:MultiTest", secondPath)
assert(paths.resolve(secondPath) == secondFolder, "A returned duplicate-parent path must resolve to the exact second folder")
local platform = roblox.Instance.new("Part")
platform.Name = "Platform1"
platform.Parent = paths.resolve(secondPath)
paths.beginSnapshot()
assert(paths.resolve(paths.toPath(platform)) == platform)
assert(#firstFolder:GetChildren() == 0 and #secondFolder:GetChildren() == 1)
for _, name in {"A.B", "A/B", "A%2FB", "A\\B", "A+B", "A B", "café/日本語"} do
  local child = roblox.Instance.new("Folder")
  child.Name = name
  child.Parent = secondFolder
  paths.beginSnapshot()
  assert(paths.resolve(paths.toPath(child)) == child, "Encoded names must round-trip: " .. name)
end
for _, malformed in {"/Workspace/1:Bad%", "/Workspace/1:Bad%GG", "/Workspace/0:MultiTest", "/Workspace/99:MultiTest", "/Missing/1:MultiTest"} do
  assert(paths.resolve(malformed) == nil, "Malformed or missing paths must never fall back to another instance")
end
assert(paths.resolve("Workspace.MultiTest") == firstFolder, "Legacy dot paths still work")
local serializer = loadModule("Serializer", { PathResolver = { resolve = function() return nil end, toPath = function() return "Workspace.Part" end } })
local function close(a, b) assert(math.abs(a-b) < 0.0001, tostring(a) .. " != " .. tostring(b)) end
do
	local panel = roblox.Instance.new("Frame")
	assert(serializer.applyProperty(panel, "Size", {0.5, 0, 0.7, 0}))
	for _, size in {{0, 760, 0, 504}, {760, 504}, {__type="UDim2", xs=1, xo=0, ys=1, yo=-16}} do
		local applied, reason = serializer.applyProperty(panel, "Size", size)
		assert(not applied and reason:find("Scale only"), reason)
		close(panel.Size.X.Scale, 0.5)
	end
	assert(not serializer.applyProperty(panel, "Position", {1, -16, 0, 0}))
	local padding = roblox.Instance.new("UIPadding")
	assert(serializer.applyProperty(padding, "PaddingLeft", {0.03, 0}))
	assert(not serializer.applyProperty(padding, "PaddingLeft", {0, 8}))
end
local gradient = roblox.Instance.new("UIGradient")
local ok, err = serializer.applyProperty(gradient, "Transparency", {0, 0.5, 1})
assert(ok, err)
assert(typeof(gradient.Transparency) == "NumberSequence")
assert(#gradient.Transparency.Keypoints == 3)
close(gradient.Transparency.Keypoints[2].Value, 0.5)
assert(serializer.applyProperty(gradient, "Transparency", {0, 1}))
assert(typeof(gradient.Transparency) == "NumberSequence")
local part = roblox.Instance.new("Part")
assert(serializer.applyProperty(part, "Color", "#FF8000"))
close(part.Color.R, 1); close(part.Color.G, 128/255); close(part.Color.B, 0)
assert(serializer.applyProperty(part, "Color", {rgb = {1, 0, 0}}))
close(part.Color.R, 1/255)
assert(serializer.applyProperty(part, "Color", {__type = "Color3", r = 1, g = 0, b = 0}))
close(part.Color.R, 1)
assert(serializer.applyProperty(part, "Color", {__type = "Color3", r = 255, g = 0, b = 0}))
close(part.Color.R, 1); close(part.Color.G, 0)
assert(serializer.applyProperty(part, "CFrame", {position = {5, 6, 7}, rotation = {0, 90, 0}}))
close(part.CFrame.Position.X, 5); close(part.CFrame.LookVector.X, -1)
assert(serializer.applyProperty(gradient, "Color", {{time=0, color="#000000"}, {time=1, color="#FFFFFF"}}))
assert(typeof(gradient.Color) == "ColorSequence")
-- Property-name confusion from real model output must be resolved by the live
-- datatype, while genuine Decal/Texture.Color3 members remain untouched.
local stroke = roblox.Instance.new("UIStroke")
assert(serializer.applyProperty(stroke, "Color3", "#FF8000"))
close(stroke.Color.R, 1); close(stroke.Color.G, 128/255)
assert(serializer.resolvePropertyName(stroke, "Color3") == "Color")
for _, className in {"Decal", "Texture"} do
	local decal = roblox.Instance.new(className)
	assert(serializer.resolvePropertyName(decal, "Color3") == "Color3")
	assert(serializer.applyProperty(decal, "Color3", {rgb={1,0,0}}))
	close(decal.Color3.R, 1/255)
end
local label = roblox.Instance.new("TextLabel")
local beforeText = label.TextColor3
ok, err = serializer.applyProperty(label, "Color3", "#FF0000")
assert(not ok and err:find("TextColor3") and err:find("BackgroundColor3"), err)
assert(label.TextColor3 == beforeText)
ok, err = serializer.applyProperty(gradient, "Color3", "#FF0000")
assert(not ok and err:find("ColorSequence"), err)
local normalized, nameError = serializer.normalizeProperties(stroke, {Color="#FFFFFF", Color3="#000000"})
assert(normalized == nil and nameError:find("target the same property"), nameError)
-- Exercise production transforms with Roblox datatypes and a stub pivot/undo
-- boundary. Studio recording/physics behavior still needs in-engine testing.
local pivots = {}
local recordings = 0
local fakeGame = { GetService = function() return {
	TryBeginRecording = function() recordings += 1; return "test-undo" end,
	FinishRecording = function() end,
} end }
local instanceTools = loadModule("InstanceTools", { Serializer = serializer, BatchContext = {isSuppressed = function() return false end} }, fakeGame)
local uiTools = loadModule("UITreeTools", {Serializer=serializer, BatchContext={isSuppressed=function() return false end}, PathResolver={}}, fakeGame)
local guiParent = roblox.Instance.new("Folder")
local root, count, _, treeError = uiTools.createTree({class="ScreenGui", children={Panel={class="Frame", children={Outline={class="UIStroke", props={Color3="#FF8000"}}}}}}, guiParent)
assert(root and count == 3, treeError)
close(root.Panel.Outline.Color.G, 128/255)
local previousRecordings = recordings
local previousChildren = #guiParent:GetChildren()
for _, badChild in {
	{class="Frame", props={Size={0, 760, 0, 504}}},
	{class="TextLabel", props={Color3="#FF0000"}},
	{class="UIStroke", props={Color3="#000000", Color="#FFFFFF"}},
	{class="UIStroke", props={Thickness="not a number"}},
	{class="DefinitelyNotARobloxClass"},
} do
	root, count, _, treeError = uiTools.createTree({class="ScreenGui", children={Panel={class="Frame", children={Bad=badChild}}}}, guiParent)
	assert(root == nil and count == 0 and treeError:find("tree.children.Panel.children.Bad"), treeError)
	assert(#guiParent:GetChildren() == previousChildren and recordings == previousRecordings, "Preflight must not parent instances or open an undo recording")
end
local fixtures = {Outline=stroke, Parent=guiParent}
local routerDependencies = {
	Serializer=serializer, InstanceTools=instanceTools, UITreeTools=uiTools,
	PathResolver={beginSnapshot=function() end, resolve=function(path) return fixtures[path] end, toPath=function(inst) return inst.Name end},
	BatchTools={init=function() end}, ReadTools={}, ScriptTools={}, DiagnosticTools={}, PlaytestTools={}, ReferenceTools={},
}
local router = loadModule("CommandRouter", routerDependencies, fakeGame)
local realPathDependencies = table.clone(routerDependencies)
realPathDependencies.PathResolver = paths
local realPathRouter = loadModule("CommandRouter", realPathDependencies, fakeGame)
-- Exercise creation through the production router, not a JS path mock.
for index = 2, 21 do
  local created = realPathRouter.dispatch("create_instance", {
    className = "Part", parentPath = secondPath,
    -- Tagged vectors avoid Lune's missing engine property defaults; the path
    -- and mutation handlers are the production modules.
    properties = {Name = "Platform" .. index, Anchored = true,
      Size = {__type = "Vector3", x = 8, y = 1, z = 8},
      Position = {__type = "Vector3", x = (index - 1) * 10, y = 5, z = 0}},
  })
  assert(created.success, created.error)
  local resolved = paths.resolve(created.data.path)
  assert(resolved and resolved.Parent == secondFolder and resolved.Name == "Platform" .. index)
end
assert(#firstFolder:GetChildren() == 0, "Creation must never fall back to the first duplicate folder")
-- With existingBehavior="skip", a repeated request reuses the matching
-- instance without duplicate objects, mutation or undo. Compare native
-- properties and attributes, not table identity or names alone.
local retryRequest = {
  className = "Part", parentPath = secondPath, existingBehavior = "skip",
  properties = {Name = "RetryPart", Anchored = true, Size = {__type="Vector3", x=8, y=1, z=8}, Material="Neon"},
  attributes = {BuildId="retry", Offset={__type="Vector3", x=1, y=2, z=3}},
}
local firstCreate = realPathRouter.dispatch("create_instance", retryRequest)
assert(firstCreate.success, firstCreate.error)
local recordingCount, childCount = recordings, #secondFolder:GetChildren()
local reused = realPathRouter.dispatch("create_instance", retryRequest)
assert(reused.success and reused.data.created == false and reused.data.skipped, reused.error)
assert(reused.data.path == firstCreate.data.path and recordings == recordingCount and #secondFolder:GetChildren() == childCount)
local conflict = table.clone(retryRequest)
conflict.properties = {Name="RetryPart", Size={__type="Vector3", x=99, y=1, z=8}}
local conflictResult = realPathRouter.dispatch("create_instance", conflict)
assert(not conflictResult.success and conflictResult.error:find("Size differs") and conflictResult.error:find("RetryPart"))
conflict = table.clone(retryRequest); conflict.attributes = {BuildId="different"}
assert(not realPathRouter.dispatch("create_instance", conflict).success)
conflict = table.clone(retryRequest); conflict.existingBehavior = "error"
assert(not realPathRouter.dispatch("create_instance", conflict).success)
assert(recordings == recordingCount and #secondFolder:GetChildren() == childCount, "Conflicts must not mutate or open undo")
local namedFolder = realPathRouter.dispatch("create_instance", {className="Folder", parentPath=secondPath, properties={Name="RetryPart"}, existingBehavior="create"})
assert(namedFolder.success, namedFolder.error)
reused = realPathRouter.dispatch("create_instance", retryRequest)
assert(reused.success and paths.resolve(reused.data.path).ClassName == "Part", "Class and property matching must select the single correct duplicate")
local differentProperties = realPathRouter.dispatch("create_instance", {className="Part", parentPath=secondPath,
  properties={Name="RetryPart", Size={__type="Vector3", x=99, y=1, z=8}}, existingBehavior="create"})
assert(differentProperties.success, differentProperties.error)
reused = realPathRouter.dispatch("create_instance", retryRequest)
assert(reused.success and paths.resolve(reused.data.path).Size.X == 8, "Requested properties must distinguish same-name, same-class instances")
conflict = table.clone(retryRequest); conflict.existingBehavior = "create"
local intentional = realPathRouter.dispatch("create_instance", conflict)
assert(intentional.success and paths.resolve(intentional.data.path) ~= paths.resolve(reused.data.path))
recordingCount, childCount = recordings, #secondFolder:GetChildren()
local ambiguous = realPathRouter.dispatch("create_instance", retryRequest)
assert(not ambiguous.success and ambiguous.error:find("Multiple children match") and ambiguous.error:find("/1:RetryPart") and ambiguous.error:find("/4:RetryPart"))
assert(recordings == recordingCount and #secondFolder:GetChildren() == childCount)
-- Without existingBehavior the plugin creates: Roblox allows duplicate names,
-- and a retried command is recognised by its operation id, not by its shape.
local defaulted = table.clone(retryRequest); defaulted.existingBehavior = nil
local duplicate = realPathRouter.dispatch("create_instance", defaulted)
assert(duplicate.success and duplicate.data.created == true and duplicate.data.skipped == false, duplicate.error)
assert(#secondFolder:GetChildren() == childCount + 1, "The default must create a new instance beside the existing one")
assert(not realPathRouter.dispatch("create_instance", {className="Part", parentPath=secondPath, existingBehavior="reuse"}).success, "An unknown existingBehavior is refused")
local setResult = router.dispatch("set_property", {path="Outline", property="Color3", value="#00FF00"})
assert(setResult.success and setResult.data.property == "Color" and setResult.data.verification.readable, setResult.error)
close(setResult.data.after.Color.g, 1)
assert(setResult.data.after.Color3 == nil)
local createResult = router.dispatch("create_instance", {className="UIStroke", parentPath="Parent", properties={Name="Outline", Color3="#FF8000"}})
assert(createResult.success, createResult.error)
close(createResult.data.after.properties.Color.g, 128/255)
assert(createResult.data.after.properties.Color3 == nil)
local target = { Name = "Model", IsA = function(_, kind) return kind == "PVInstance" end }
function target:GetPivot() return pivots[self] end
function target:PivotTo(pivot) pivots[self] = pivot end
pivots[target] = roblox.CFrame.new(4,5,6) * roblox.CFrame.fromOrientation(0, math.rad(90), 0)
assert(instanceTools.transform(target, {position={10,11,12}}))
close(pivots[target].LookVector.X, -1); close(pivots[target].Position.Y, 11)
assert(instanceTools.transform(target, {position={0,0,-2}, space="local"}))
close(pivots[target].Position.X, 8); close(pivots[target].Position.Z, 12)
assert(instanceTools.transform(target, {lookAt={8,11,2}}))
close(pivots[target].LookVector.Z, -1)
assert(instanceTools.transform(target, {lookAt={8,30,12}}))
close(pivots[target].LookVector.Y, 1)
assert(not instanceTools.transform(target, {lookAt={8,11,12}}))
assert(not instanceTools.transform(target, {rotation={0,0,0}, lookAt={0,0,0}}))
assert(not instanceTools.transform(target, {position={0/0,0,0}}))
assert(not instanceTools.transform(target, {lookAt={8,30,12}, up={0,1,0}}))
-- Narrow snapshots must not touch large source/attributes unnecessarily.
local sourceReads, attributeReads = 0, 0
local readTools = loadModule("ReadTools", {
	Serializer = serializer,
  ScriptIndex = {}, ReadPages = {},
	PropertySchema = {forInstance = function() return {"Name", "Source"} end},
	PathResolver = {toPath = function() return "Workspace.Model" end},
}, {GetService = function() return {GetEditorSource = function() sourceReads += 1; return "print('live editor source')" end} end})
function target:GetAttributes() attributeReads += 1; return {tag="value"} end
local scoped = readTools.getProperties(target, false, {"__transform"})
assert(scoped.Name == nil and scoped.__attributes == nil and scoped.__transform.forwardAxis == "-Z")
close(scoped.__transform.forward[2], 1)
assert(attributeReads == 0)
local sourceTarget = setmetatable({Name="Main", IsA=function(_, kind) return kind == "LuaSourceContainer" end, GetAttributes=function() return {} end}, {
	__index=function(_, key) if key == "Source" then error("Saved Source must not be read implicitly") end end,
})
assert(readTools.getProperties(sourceTarget, false).Source == nil)
assert(sourceReads == 0)
assert(readTools.getProperties(sourceTarget, true, {"Source"}).Source == "print('live editor source')")
assert(sourceReads == 1)
-- Immutable paging, revision identity, Unicode fragments and diagnostics scope.
local revisionCounter = 0
local http = {GenerateGUID=function() revisionCounter += 1; return "revision-" .. tostring(revisionCounter) end, JSONEncode=function(_, value) return serde.encode("json", value) end}
local pageGame = {GetService=function() return http end}
local pages = loadModule("ReadPages", {}, pageGame)
local rows = {}
for index = 1, 120 do table.insert(rows, {path="Workspace.Item" .. index, text=string.rep("x", 300)}) end
local page = pages.first("scope", rows, 50)
assert(#page.items <= 50 and #http:JSONEncode(page.items) < 6500 and page.total == 120 and not page.complete)
local firstCursor = page.nextCursor
assert(not pcall(function() pages.next("another-scope", firstCursor, 50) end))
local visited = #page.items
while page.nextCursor do page = pages.next("scope", page.nextCursor, 50); visited += #page.items end
assert(visited == 120 and page.complete)
for index = 1, 17 do pages.first("other", {{index=index}}, 1) end
assert(not pcall(function() pages.next("scope", firstCursor, 50) end))
local revisions = loadModule("ScriptRevision", {}, pageGame)
local targetA, targetB = {}, {}
local originalRevision = revisions.get(targetA, "same source")
assert(revisions.get(targetA, "same source") == originalRevision)
assert(revisions.get(targetA, "external edit") ~= originalRevision)
assert(revisions.get(targetB, "same source") ~= originalRevision)
local sourceText = string.rep("😀", 10000)
local sourceFixture = {Name="Long", ClassName="Script", IsA=function(_, class) return class == "LuaSourceContainer" end}
local readRouter = loadModule("CommandRouter", {
  Serializer=serializer, InstanceTools={}, UITreeTools={}, BatchTools={init=function() end},
  PathResolver={beginSnapshot=function() end, resolve=function(path) return if path == "Long" then sourceFixture else nil end, toPath=function() return "Long" end},
  ScriptTools={read=function() return sourceText end}, ScriptRevision=revisions,
  ReadTools={}, ReadPages=pages, ScriptIndex={}, DiagnosticTools={}, PlaytestTools={}, ReferenceTools={},
}, fakeGame)
local firstFragment = readRouter.dispatch("read_script", {path="Long", startLine=1, endLine=1, maxCharacters=16000})
assert(firstFragment.success and firstFragment.data.partialLine and firstFragment.data.nextChar == 16001)
assert(utf8.len(firstFragment.data.source) == 4000)
local secondFragment = readRouter.dispatch("read_script", {path="Long", startLine=1, endLine=1, startChar=16001, expectedRevision=firstFragment.data.sourceRevision})
assert(secondFragment.success and utf8.len(secondFragment.data.source) == 4000)
assert(not readRouter.dispatch("read_script", {path="Long", startLine=1, endLine=1, startChar=2}).success)
sourceText = "external edit"
assert(not readRouter.dispatch("read_script", {path="Long", startLine=1, endLine=1, expectedRevision=firstFragment.data.sourceRevision}).success)
local diagnostics = loadModule("DiagnosticTools", {ReadTools=readTools, PathResolver={resolve=function() return nil end}, ScriptIndex={}}, fakeGame)
assert(not pcall(function() diagnostics.scanAll("Missing.Root") end), "Missing diagnostic scope must not report a clean scan")
-- Test the actual ScriptTools module with a ScriptEditorService test double.
-- The plugin must not strip the whitespace supplied by the model/host.
local scriptEditor = {
	UpdateSourceAsync = function(_, target, update)
		local updated = update(target.Source)
		if updated ~= nil then
			target.Source = updated
		end
	end,
}
local scriptTools = loadModule("ScriptTools", {
	ReadTools = { readSource = function(target) return target.Source end },
	BatchContext = { isSuppressed = function() return true end },
}, {
	GetService = function(_, name)
		return if name == "ScriptEditorService" then scriptEditor else {}
	end,
})
local readableSource = "-- Setup\r\nlocal enabled = true\r\n\r\nlocal function run()\r\n\tif enabled then\r\n\t\tprint('ready')\r\n\tend\r\nend\r\n"
local sourceParent = roblox.Instance.new("Folder")
local readableScript, createError = scriptTools.create(sourceParent, "Readable", "Script", readableSource)
assert(readableScript, createError)
assert(readableScript.Source == readableSource, "create must preserve source formatting exactly")
local replacement = "\t\tlocal message = 'ready'\r\n\r\n\t\tprint(message)"
local patchedSource = readableSource:gsub("\t\tprint%('ready'%)", function() return replacement end)
local patchedOk, patchError = scriptTools.patch(readableScript, {{old = "\t\tprint('ready')", new = replacement}}, readableSource)
assert(patchedOk, patchError)
assert(readableScript.Source == patchedSource, "patch must preserve replacement and surrounding formatting exactly")
local rewrittenSource = patchedSource .. "\r\n-- Ready.\r\n"
local writtenOk, writeError = scriptTools.write(readableScript, rewrittenSource, patchedSource)
assert(writtenOk, writeError)
assert(readableScript.Source == rewrittenSource, "write must preserve source formatting exactly")

-- Several chats share one Studio, so commands interleave whenever one yields.
-- Batch suppression and the path cache must each stay with their own command.
do
	local batchContext = loadModule("BatchContext", {})
	assert(not batchContext.isSuppressed(), "nothing is suppressed outside a batch")
	local otherSawSuppression: boolean? = nil
	local insideSawSuppression = false
	local nestedStillSuppressed = false
	local batch = coroutine.create(function()
		batchContext.run(function()
			insideSawSuppression = batchContext.isSuppressed()
			batchContext.run(function() end)
			nestedStillSuppressed = batchContext.isSuppressed()
			coroutine.yield() -- the batch is waiting on Studio here
		end)
	end)
	coroutine.resume(batch)
	-- Another chat's command arrives while the batch is yielding.
	coroutine.resume(coroutine.create(function() otherSawSuppression = batchContext.isSuppressed() end))
	assert(insideSawSuppression, "a batch suppresses recordings for its own sub-commands")
	assert(nestedStillSuppressed, "a nested batch leaving must not lift the outer batch's suppression")
	assert(otherSawSuppression == false, "a command from another chat must never join a yielding batch's recording")
	coroutine.resume(batch)
	assert(not batchContext.isSuppressed(), "suppression ends with the batch")
	local failedOk = pcall(batchContext.run, function() error("boom") end)
	assert(not failedOk and not batchContext.isSuppressed(), "a failing batch must not leave its coroutine suppressed")

	-- One command's snapshot reset must not disturb another command mid-resolve.
	local twinA = roblox.Instance.new("Folder")
	twinA.Name = "Twin"
	twinA.Parent = pathWorkspace
	local twinB = roblox.Instance.new("Folder")
	twinB.Name = "Twin"
	twinB.Parent = pathWorkspace
	local resolvedAfterInterleave: any = nil
	local first = coroutine.create(function()
		paths.beginSnapshot()
		local path = paths.toPath(twinB)
		coroutine.yield()
		resolvedAfterInterleave = paths.resolve(path)
	end)
	coroutine.resume(first)
	coroutine.resume(coroutine.create(function()
		paths.beginSnapshot()
		assert(paths.resolve(paths.toPath(twinA)) == twinA)
	end))
	coroutine.resume(first)
	assert(resolvedAfterInterleave == twinB, "a path taken before another command ran must still resolve to the same instance")
end

-- Rewind records and revert_changes, against the production modules.
do
	local revDataModel = roblox.Instance.new("DataModel")
	local revWorkspace = roblox.Instance.new("Folder")
	revWorkspace.Name = "Workspace"
	revWorkspace.Parent = revDataModel
	local revServices = { Workspace = revWorkspace }
	for _, name in {"Players", "Lighting", "ReplicatedFirst", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer", "SoundService", "Teams", "TextChatService", "MaterialService"} do
		local service = roblox.Instance.new("Folder")
		service.Name = name
		service.Parent = revDataModel
		revServices[name] = service
	end
	local guidCounter = 0
	revServices.HttpService = {
		UrlEncode = pathServices.HttpService.UrlEncode,
		GenerateGUID = function()
			guidCounter += 1
			return "rev-guid-" .. tostring(guidCounter)
		end,
		JSONDecode = function(_, text) return serde.decode("json", text) end,
		JSONEncode = function(_, value) return serde.encode("json", value) end,
	}
	local finishOperations = {}
	local recordingCounter = 0
	local refuseRecording = false
	revServices.ChangeHistoryService = {
		TryBeginRecording = function()
			if refuseRecording then return nil end
			recordingCounter += 1
			return "rev-recording-" .. tostring(recordingCounter)
		end,
		FinishRecording = function(_, _, operation)
			table.insert(finishOperations, operation)
		end,
	}
	revServices.ScriptEditorService = {
		UpdateSourceAsync = function(_, target, update)
			local updated = update(target.Source)
			if updated ~= nil then target.Source = updated end
		end,
	}
	revServices.Selection = { Get = function() return {} end, Set = function() end }
	local loadedObjects = {}
	local revGame = {
		GetService = function(_, name) return assert(revServices[name], "Unknown service " .. name) end,
		GetObjects = function(_, _) return loadedObjects end,
	}
	local revPaths, revPathsEnvironment = loadModuleWithEnvironment("PathResolver", {}, revGame, revWorkspace)
	revPathsEnvironment.game = revDataModel
	local revSerializer = loadModule("Serializer", { PathResolver = revPaths }, revGame, revWorkspace)
	local revBatchContext = loadModule("BatchContext", {}, revGame, revWorkspace)
	local revStore = loadModule("RevertStore", { PathResolver = revPaths }, revGame, revWorkspace)
	local revRevert = loadModule("RevertTools", { PathResolver = revPaths, Serializer = revSerializer, RevertStore = revStore }, revGame, revWorkspace)
	local revInstanceTools = loadModule("InstanceTools", { Serializer = revSerializer, BatchContext = revBatchContext, RevertStore = revStore }, revGame, revWorkspace)
	local revValueText = loadModule("ValueText", {}, revGame, revWorkspace)
	local revLuau = loadModule("LuauTools", { PathResolver = revPaths, ValueText = revValueText, RevertStore = revStore }, revGame, revWorkspace)
	local revModules = loadModule("ModuleTools", { PathResolver = revPaths, LuauTools = revLuau, RevertStore = revStore }, revGame, revWorkspace)
	local revUiTree = loadModule("UITreeTools", { Serializer = revSerializer, BatchContext = revBatchContext, PathResolver = revPaths }, revGame, revWorkspace)
	local revScriptTools = loadModule("ScriptTools", {
		ReadTools = { readSource = function(target) return target.Source end },
		BatchContext = revBatchContext,
	}, revGame, revWorkspace)
	local revBatch = loadModule("BatchTools", { BatchContext = revBatchContext, RevertStore = revStore }, revGame, revWorkspace)
	local revDependencies = {
		Serializer = revSerializer,
		InstanceTools = revInstanceTools,
		UITreeTools = revUiTree,
		BatchTools = revBatch,
		PathResolver = revPaths,
		ScriptTools = revScriptTools,
		ModuleTools = revModules,
		LuauTools = revLuau,
		RevertStore = revStore,
		RevertTools = revRevert,
		ReadTools = { getProperties = function() return { __transform = {} } end },
		ScriptRevision = { get = function(_, source) return "rev:" .. tostring(#source) end },
		DiagnosticTools = {}, PlaytestTools = {}, ReferenceTools = {},
	}
	for name, value in ROUTER_STANDINS do
		if revDependencies[name] == nil then revDependencies[name] = value end
	end
	local revRouter = loadModule("CommandRouter", revDependencies, revGame, revWorkspace)
	local function dispatch(command, params)
		local result = revRouter.dispatch(command, params or {})
		assert(result.success, command .. ": " .. tostring(result.error))
		return result.data
	end
	local function statuses(data)
		local out = {}
		for index, row in data.rows do out[index] = row.status end
		return table.concat(out, ",")
	end
	local function cloneRecord(record)
		if type(record) ~= "table" then return record end
		local copy = {}
		for key, value in record do copy[key] = cloneRecord(value) end
		return copy
	end

	local made = dispatch("create_instance", { className = "Part", parentPath = "Workspace", properties = { Name = "RewindPart", Anchored = true } })
	assert(made.revert and made.revert[1].kind == "create" and made.revert[1].count == 0 and made.revert[1].target.path == "Workspace.RewindPart")
	local part = revPaths.resolve("Workspace.RewindPart")
	local colorSet = dispatch("set_property", { path = "Workspace.RewindPart", property = "Color", value = "#FF0000" })
	assert(colorSet.revert[1].kind == "property" and colorSet.revert[1].property == "Color" and colorSet.revert[1].before.__type == "Color3")
	local colorAgain = dispatch("set_property", { path = "Workspace.RewindPart", property = "Color", value = "#00FF00" })
	local propertyChain = revRouter.dispatch("revert_changes", { records = { colorSet.revert[1], colorAgain.revert[1] }, apply = false })
	assert(propertyChain.success and statuses(propertyChain.data) == "ok,ok", statuses(propertyChain.data))
	local mismatch = revRouter.dispatch("revert_changes", { records = { colorSet.revert[1], colorAgain.revert[1] }, apply = true, expected = { "done", "ok" } })
	assert(not mismatch.success and mismatch.code == "revert_conflict" and mismatch.data.unmodified and part.Color.G == 1, "an expected mismatch changes nothing")
	local appliedChain = revRouter.dispatch("revert_changes", { records = { colorSet.revert[1], colorAgain.revert[1] }, apply = true, expected = { "ok", "ok" } })
	assert(appliedChain.success and appliedChain.data.applied == 2, appliedChain.error)
	assert(revSerializer.valuesEqual(part.Color, revSerializer.deserialize(colorSet.revert[1].before, "Color3")), "the property chain returns to the first color")

	dispatch("create_instance", { className = "Folder", parentPath = "Workspace", properties = { Name = "PropertyTarget" } })
	local parented = dispatch("create_instance", { className = "Part", parentPath = "Workspace", properties = { Name = "ParentedByProperty" } })
	local parentSet = dispatch("set_property", { path = "Workspace.ParentedByProperty", property = "Parent", value = "Workspace.PropertyTarget" })
	assert(parentSet.revert[1].kind == "move" and parentSet.revert[1].fromName == "ParentedByProperty", "set_property Parent emits a move record")
	local attributeSet = revRouter.dispatch("set_property", { path = "Workspace.PropertyTarget.ParentedByProperty", property = "RewindAttribute", value = 1 })
	assert(not attributeSet.success, "attributes are not properties of set_property")
	local orphaned = dispatch("create_instance", { className = "Part", parentPath = "Workspace", properties = { Name = "OrphanedByProperty" } })
	assert(orphaned.revert and orphaned.revert[1].kind == "create")
	local orphanSet = dispatch("set_property", { path = "Workspace.OrphanedByProperty", property = "Parent" })
	assert(orphanSet.revert == nil, "setting Parent to nil cannot be represented, so revert must stay absent")

	local moveTarget = dispatch("create_instance", { className = "Folder", parentPath = "Workspace", properties = { Name = "MoveTarget" } })
	local moveProperty = dispatch("set_property", { path = "Workspace.RewindPart", property = "Anchored", value = false })
	local moved = dispatch("reparent_instance", { path = "Workspace.RewindPart", newParentPath = "Workspace.MoveTarget", newName = "MovedPart" })
	assert(moved.revert[1].kind == "move" and moved.revert[1].fromName == "RewindPart" and moved.revert[1].toName == "MovedPart")
	local tokenless = cloneRecord(moveProperty.revert[1])
	tokenless.target.token = nil
	tokenless.target.path = "Workspace.RewindPart"
	local rewriteCheck = revRouter.dispatch("revert_changes", { records = { tokenless, moved.revert[1] }, apply = false })
	assert(rewriteCheck.success and statuses(rewriteCheck.data) == "ok,ok", "token-less paths rewrite across a move: " .. statuses(rewriteCheck.data))

	local deleteData = dispatch("delete_instance", { path = "Workspace.MoveTarget.MovedPart" })
	assert(deleteData.revert and deleteData.revert[1], "delete emitted no record")
	assert(deleteData.revert[1].kind == "delete", "delete kind " .. tostring(deleteData.revert[1].kind))
	assert(deleteData.revert[1].name == "MovedPart", "delete name " .. tostring(deleteData.revert[1].name))
	local deletedFound = revStore.find(deleteData.revert[1].target.token)
	assert(deletedFound ~= nil, "delete token does not resolve")
	assert(revStore.isHeld(deletedFound), "deleted instance is not held")
	local moveDelete = revRouter.dispatch("revert_changes", { records = { moved.revert[1], deleteData.revert[1] }, apply = false })
	assert(moveDelete.success and statuses(moveDelete.data) == "ok,ok", "move then delete chains through the overlay: " .. statuses(moveDelete.data))
	local moveDeleteApplied = revRouter.dispatch("revert_changes", { records = { moved.revert[1], deleteData.revert[1] }, apply = true })
	assert(moveDeleteApplied.success and revPaths.resolve("Workspace.RewindPart") ~= nil, "delete then move are put back")
	local externallyDeleted = dispatch("create_instance", { className = "Part", parentPath = "Workspace", properties = { Name = "ExternallyDeleted", Anchored = false } })
	local externalProperty = dispatch("set_property", { path = "Workspace.ExternallyDeleted", property = "Anchored", value = true })
	local externalInst = revPaths.resolve("Workspace.ExternallyDeleted")
	externalInst.Parent = nil
	local externalCheck = revRouter.dispatch("revert_changes", { records = { externalProperty.revert[1] }, apply = false })
	assert(externalCheck.success and externalCheck.data.rows[1].status == "gone" and externalCheck.data.rows[1].reason == "It was deleted since", statuses(externalCheck.data))
	assert(externallyDeleted.revert[1].kind == "create")
	local serviceScript = dispatch("create_script", { parentPath = "TextChatService", name = "ServiceScript", scriptType = "Script", source = "print('service')" })
	local serviceCheck = revRouter.dispatch("revert_changes", { records = { serviceScript.revert[1] }, apply = false })
	assert(serviceCheck.success and serviceCheck.data.rows[1].status == "ok", "a creation under TextChatService is in the place")

	local pivotFake = { ClassName = "Part", Name = "PivotFake", Parent = revWorkspace, pivot = roblox.CFrame.new() }
	function pivotFake:IsA(kind) return kind == "PVInstance" or kind == "Part" end
	function pivotFake:GetPivot() return self.pivot end
	function pivotFake:PivotTo(pivot) self.pivot = pivot end
	local baseResolve, baseToPath = revPaths.resolve, revPaths.toPath
	revPaths.resolve = function(path)
		if path == "Workspace.PivotFake" then return pivotFake end
		return baseResolve(path)
	end
	revPaths.toPath = function(inst)
		if inst == pivotFake then return "Workspace.PivotFake" end
		return baseToPath(inst)
	end
	local slashParent = dispatch("create_instance", { className = "Folder", parentPath = "Workspace", properties = { Name = "A/B" } })
	local slashChild = dispatch("create_instance", { className = "Part", parentPath = slashParent.path, properties = { Name = "CanonicalChild", Anchored = true } })
	local slashProperty = dispatch("set_property", { path = slashChild.path, property = "Anchored", value = false })
	local slashDestination = dispatch("create_instance", { className = "Folder", parentPath = "Workspace", properties = { Name = "C/D" } })
	local slashMove = dispatch("reparent_instance", { path = slashChild.path, newParentPath = slashDestination.path })
	local slashTokenless = cloneRecord(slashProperty.revert[1])
	slashTokenless.target.token = nil
	local slashRewrite = revRouter.dispatch("revert_changes", { records = { slashTokenless, slashMove.revert[1] }, apply = false })
	assert(slashRewrite.success and statuses(slashRewrite.data) == "ok,ok", "canonical slash paths rewrite across a move: " .. statuses(slashRewrite.data))

	local mixedChild = dispatch("create_instance", { className = "Part", parentPath = slashParent.path, properties = { Name = "MixedChild", Anchored = true } })
	local mixedProperty = dispatch("set_property", { path = mixedChild.path, property = "Anchored", value = false })
	local mixedMove = dispatch("reparent_instance", { path = mixedChild.path, newParentPath = "Workspace.MoveTarget" })
	local mixedTokenless = cloneRecord(mixedProperty.revert[1])
	mixedTokenless.target.token = nil
	local mixedRewrite = revRouter.dispatch("revert_changes", { records = { mixedTokenless, mixedMove.revert[1] }, apply = false })
	assert(mixedRewrite.success and statuses(mixedRewrite.data) == "gone,ok", "a mixed-form rewrite is skipped: " .. statuses(mixedRewrite.data))

	local transformed = dispatch("transform_instance", { path = "Workspace.PivotFake", position = { 4, 5, 6 } })
	assert(transformed.revert[1].kind == "pivot" and #transformed.revert[1].before == 12 and #transformed.revert[1].after == 12)
	local pivotCheck = revRouter.dispatch("revert_changes", { records = { transformed.revert[1] }, apply = true })
	assert(pivotCheck.success and pivotCheck.data.rows[1].status == "ok")
	revPaths.resolve, revPaths.toPath = baseResolve, baseToPath

	local scriptData = dispatch("create_script", { parentPath = "ServerScriptService", name = "RewindScript", scriptType = "Script", source = "print('one')\n" })
	assert(scriptData.revert[1].kind == "create" and #scriptData.revert == 1, "create_script emits only its create record")
	local written = dispatch("write_script", { path = "ServerScriptService.RewindScript", source = "print('two')\r\n" })
	assert(written.revert[1].kind == "source" and written.revert[1].target.path == "ServerScriptService.RewindScript")
	local patched = dispatch("patch_script", { path = "ServerScriptService.RewindScript", patches = { { old = "two", new = "three" } } })
	assert(patched.revert[1].kind == "source")
	local sourceCheck = revRouter.dispatch("revert_changes", { records = { written.revert[1] }, apply = false })
	assert(sourceCheck.success and sourceCheck.data.rows[1].status == "ok" and sourceCheck.data.rows[1].path == "ServerScriptService.RewindScript")

	local guardedCreate = cloneRecord(scriptData.revert[1])
	guardedCreate.source = "print('three')\r\n\n\n"
	local guardCheck = revRouter.dispatch("revert_changes", { records = { guardedCreate }, apply = false })
	assert(guardCheck.success and guardCheck.data.rows[1].status == "ok", "create source comparison normalises newlines")
	guardedCreate.source = "print('one')\n"
	local guardChanged = revRouter.dispatch("revert_changes", { records = { guardedCreate }, apply = false })
	assert(guardChanged.success and guardChanged.data.rows[1].status == "changed" and guardChanged.data.rows[1].reason == "Its text was edited since")

	local scriptDelete = dispatch("delete_instance", { path = "ServerScriptService.RewindScript" })
	local heldSource = revRouter.dispatch("revert_changes", { records = { scriptData.revert[1], written.revert[1], scriptDelete.revert[1] }, apply = false })
	assert(heldSource.success and statuses(heldSource.data) == "ok,covered,covered", statuses(heldSource.data))

	local doomed = dispatch("create_instance", { className = "Folder", parentPath = "Workspace", properties = { Name = "Doomed" } })
	local doomedApply = revRouter.dispatch("revert_changes", { records = { doomed.revert[1] }, apply = true })
	local doomedToken = doomed.revert[1].target.token
	assert(doomedApply.success and doomedApply.data.rows[1].status == "ok" and revPaths.resolve("Workspace.Doomed") == nil and revStore.isHeld(revStore.find(doomedToken)), "undoing a creation unparents and holds it")

	local coveredCreate = dispatch("create_instance", { className = "Folder", parentPath = "Workspace", properties = { Name = "Covered" } })
	local coveredChild = dispatch("create_instance", { className = "Part", parentPath = "Workspace.Covered", properties = { Name = "Inside" } })
	local coveredProperty = dispatch("set_property", { path = "Workspace.Covered.Inside", property = "Anchored", value = true })
	local coveredCreateRecord = cloneRecord(coveredCreate.revert[1])
	coveredCreateRecord.count = nil
	local covered = revRouter.dispatch("revert_changes", { records = { coveredCreateRecord, coveredProperty.revert[1] }, apply = false })
	assert(covered.success and statuses(covered.data) == "ok,covered", statuses(covered.data))
	assert(coveredChild.revert[1].kind == "create")

	local extraCreate = dispatch("create_instance", { className = "Folder", parentPath = "Workspace", properties = { Name = "Extra" } })
	dispatch("create_instance", { className = "Folder", parentPath = "Workspace.Extra", properties = { Name = "AddedLater" } })
	local extra = revRouter.dispatch("revert_changes", { records = { extraCreate.revert[1] }, apply = false })
	assert(extra.success and extra.data.rows[1].status == "changed" and extra.data.rows[1].reason == "Something else was added inside it")

	local ui = dispatch("create_ui_tree", { parentPath = "StarterGui", tree = { class = "ScreenGui", name = "RewindUi", children = { Panel = { class = "Frame" } } } })
	assert(ui.revert[1].kind == "create" and ui.revert[1].count == 1)
	local batch = dispatch("batch_ops", { ops = {
		{ id = "a", tool = "create_instance", params = { className = "Folder", parentPath = "Workspace", properties = { Name = "BatchRoot" } } },
		{ id = "b", tool = "create_instance", after = "a", params = { className = "Part", parentPath = "$a", properties = { Name = "BatchPart" } } },
	} })
	assert(batch.revert and #batch.revert == 2 and batch.revert[1].kind == "create" and batch.revert[2].kind == "create", "batch concatenates inner revert records")

	loadedObjects = { roblox.Instance.new("Model") }
	loadedObjects[1].Name = "InsertedModel"
	local asset = dispatch("insert_asset", { assetId = 44, parentPath = "Workspace" })
	assert(asset.revert and #asset.revert == 1 and asset.revert[1].kind == "create" and asset.revert[1].target.path == "Workspace.InsertedModel")
	local module = dispatch("install_module", {
		parentPath = "ReplicatedStorage.Packages", createMissing = true,
		tree = { name = "RewindModule", className = "ModuleScript", source = "return {}", children = {} },
		meta = { id = "rewind-module", version = "1" },
	})
	assert(module.revert and #module.revert == 2 and module.revert[1].target.path == "ReplicatedStorage.Packages" and module.revert[2].target.path == "ReplicatedStorage.Packages.RewindModule", "install records the missing parent before the module")
	local replacement = dispatch("install_module", {
		parentPath = "ReplicatedStorage.Packages", onExisting = "replace",
		tree = { name = "RewindModule", className = "ModuleScript", source = "return 2", children = {} },
		meta = { id = "rewind-module", version = "2" },
	})
	assert(replacement.revert == nil, "a replacement destroys the old module, so revert must stay absent")
	local licensed = dispatch("install_module", {
		parentPath = "ReplicatedStorage.ModuleDocs", createMissing = true,
		tree = { name = "LicensedModule", className = "ModuleScript", source = "return {}", children = {} },
		meta = { id = "licensed-module", version = "1" },
		licence = { name = "LicensedModule licence", text = "MIT" },
	})
	assert(licensed.revert and #licensed.revert == 3 and licensed.revert[1].target.path == "ReplicatedStorage.ModuleDocs" and licensed.revert[2].target.path == "ReplicatedStorage.ModuleDocs.LicensedModule" and licensed.revert[3].target.path == "ReplicatedStorage.ModuleDocs._Licenses", "install records created parents, module and licence folder in order")

	local failing = cloneRecord(colorSet.revert[1])
	local failingSecond = cloneRecord(colorAgain.revert[1])
	-- The colors are already back at red, so make the live values match this pair again.
	dispatch("set_property", { path = "Workspace.RewindPart", property = "Color", value = "#00FF00" })
	failing.before = { __type = "NotAThing" }
	local beforeFinishes = #finishOperations
	local failedApply = revRouter.dispatch("revert_changes", { records = { failing, failingSecond }, apply = true })
	assert(not failedApply.success and failedApply.data.rolledBack and #finishOperations == beforeFinishes + 1 and finishOperations[#finishOperations] == roblox.Enum.FinishRecordingOperation.Cancel, "a midway failure cancels its recording")
	assert(failedApply.error:find("rolled back"), failedApply.error)

	local incompleteBatch = dispatch("batch_ops", { ops = {
		{ id = "a", tool = "create_instance", params = { className = "Part", parentPath = "Workspace", properties = { Name = "BatchOrphan" } } },
		{ id = "b", tool = "set_property", after = "a", params = { path = "$a", property = "Parent" } },
	} })
	assert(incompleteBatch.revert == nil, "a batch with an unrecorded change must omit revert")
	local busyPart = dispatch("create_instance", { className = "Part", parentPath = "Workspace", properties = { Name = "BusyPart", Anchored = false } })
	local busySet = dispatch("set_property", { path = "Workspace.BusyPart", property = "Anchored", value = true })
	refuseRecording = true
	local busyApply = revRouter.dispatch("revert_changes", { records = { busySet.revert[1] }, apply = true })
	refuseRecording = false
	assert(not busyApply.success and busyApply.code == "recording_busy" and revPaths.resolve("Workspace.BusyPart").Anchored == true, "a refused recording changes nothing and carries its code")
	assert(busyPart.revert[1].kind == "create")

	for index = 1, 201 do
		local held = roblox.Instance.new("Folder")
		held.Name = "Held" .. tostring(index)
		revStore.hold(held)
		if index == 1 then firstHeld = held end
		if index == 201 then lastHeld = held end
	end
	assert(not revStore.isHeld(firstHeld) and revStore.isHeld(lastHeld), "the holding table evicts the oldest root at 200")
end


-- Compile every shipped module; Rojo packaging does not validate syntax.
-- ModuleTools: installs build unparented, land in one undo step,
-- never replace code Wright did not install, and keep the licence beside them.
do
	local Instance = roblox.Instance
	local root = Instance.new("Folder")
	root.Name = "game"
	local replicated = Instance.new("Folder")
	replicated.Name = "ReplicatedStorage"
	replicated.Parent = root
	local function resolvePath(path)
		local current = root
		for part in string.gmatch(path, "[^%.]+") do
			current = current:FindFirstChild(part)
			if not current then
				return nil
			end
		end
		return current
	end
	local function toPath(instance)
		local parts = {}
		local current = instance
		while current and current ~= root do
			table.insert(parts, 1, current.Name)
			current = current.Parent
		end
		return table.concat(parts, ".")
	end
	local begun, committed, cancelled = 0, 0, 0
	local history = {
		TryBeginRecording = function()
			begun += 1
			return "module-undo"
		end,
		FinishRecording = function(_, _, operation)
			if operation == roblox.Enum.FinishRecordingOperation.Commit then committed += 1 else cancelled += 1 end
		end,
	}
	local moduleGame = { GetService = function(_, name)
		if name == "ChangeHistoryService" then return history end
		return root:FindFirstChild(name)
	end }
	local modules = loadModule("ModuleTools", {
		PathResolver = { resolve = resolvePath, toPath = toPath },
		LuauTools = { scanSource = function(source) return if string.find(source, "loadstring", 1, true) then { "runs text as code (loadstring)" } else {} end },
	}, moduleGame)
	local tree = { name = "Zone", className = "ModuleScript", source = "return {}", children = {
		{ name = "Signal", className = "ModuleScript", source = "return 1", children = {} },
	} }
	local meta = { id = "zoneplus", version = "3.2.0", source = "github:a/b@c/src/Zone", hash = "abc" }
	local licence = { name = "ZonePlus", text = "MIT License" }

	local first = modules.install({ tree = tree, parentPath = "ReplicatedStorage.Packages", createMissing = true, onExisting = "refuse", meta = meta, licence = licence })
	assert(first.success, first.error)
	local zone = resolvePath("ReplicatedStorage.Packages.Zone")
	assert(zone and zone.ClassName == "ModuleScript" and zone:FindFirstChild("Signal"), "the tree is built and the Packages folder created")
	assert(zone:GetAttribute("WrightModule") == "zoneplus" and zone:GetAttribute("WrightModuleVersion") == "3.2.0", "the install is labelled")
	assert(resolvePath("ReplicatedStorage.Packages._Licenses.ZonePlus").Value == "MIT License", "the licence sits beside it")
	assert(first.data.path == "ReplicatedStorage.Packages.Zone" and first.data.scripts == 2 and begun == 1 and committed == 1, "one committed undo step")

	local again = modules.install({ tree = tree, parentPath = "ReplicatedStorage.Packages", onExisting = "refuse", meta = meta })
	assert(again.success and again.data.alreadyInstalled and again.data.unmodified and begun == 1, "a repeat changes nothing and opens no undo step")
	local replaced = modules.install({ tree = tree, parentPath = "ReplicatedStorage.Packages", onExisting = "replace", meta = meta })
	assert(replaced.success and replaced.data.replaced and #resolvePath("ReplicatedStorage.Packages"):GetChildren() == 2, "replace swaps Wright's own install in place")

	local mine = Instance.new("ModuleScript")
	mine.Name = "Mine"
	mine.Parent = resolvePath("ReplicatedStorage.Packages")
	local mineTree = { name = "Mine", className = "ModuleScript", source = "return 2", children = {} }
	for _, mode in { "refuse", "replace" } do
		local clash = modules.install({ tree = mineTree, parentPath = "ReplicatedStorage.Packages", onExisting = mode, meta = { id = "mine" } })
		assert(not clash.success and clash.code == "name_taken" and mine.Parent ~= nil, "someone else's module is never replaced")
	end
	local kept = modules.install({ tree = mineTree, parentPath = "ReplicatedStorage.Packages", onExisting = "keep", meta = { id = "mine" } })
	assert(kept.success and kept.data.kept and mine.Parent ~= nil, "a dependency that already exists is kept")

	local badClass = modules.install({ tree = { name = "Bad", className = "Part", children = {} }, parentPath = "ReplicatedStorage", meta = { id = "bad" } })
	assert(not badClass.success and string.find(badClass.error, "only Folders and scripts", 1, true), "only Folders and scripts are built")
	local missing = modules.install({ tree = mineTree, parentPath = "Nowhere.Packages", createMissing = true, meta = { id = "x" } })
	assert(not missing.success and cancelled == 1, "a parent that cannot be found cancels the undo step")

	local scanned = modules.install({ tree = { name = "Risky", className = "ModuleScript", source = "return loadstring('x')", children = {} },
		parentPath = "ReplicatedStorage", onExisting = "refuse", meta = { id = "github:a/risky" }, scan = true })
	assert(scanned.success and scanned.data.suspicious.count == 1 and scanned.data.suspicious.scripts[1].name == "Risky", "scanned installs report risky scripts")

	local listed = modules.list({ "Signal", "Mine" })
	local ids, names = {}, {}
	for _, item in listed.data.modules do ids[item.id] = item.path end
	for _, item in listed.data.byName do names[item.name] = item.path end
	assert(ids.zoneplus == "ReplicatedStorage.Packages.Zone" and ids["github:a/risky"], "installed modules are listed")
	assert(names.Mine == "ReplicatedStorage.Packages.Mine" and names.Signal == nil, "same-named modules are found, but not the parts of an installed module")
end

-- list_scripts and grep leave out other plugins' windows and Roblox's own UI.
do
	local SCRIPTS = { Script = true, LocalScript = true, ModuleScript = true }
	local signal = { Connect = function() return { Disconnect = function() end } end }
	local function node(className, name, parent)
		local self = { ClassName = className, Name = name, Parent = parent, children = {}, Source = "print(1)" }
		function self:IsA(kind) return kind == className or (kind == "LuaSourceContainer" and SCRIPTS[className] == true) end
		function self:GetChildren() return self.children end
		function self:IsDescendantOf(other)
			local current = self.Parent
			while current do
				if current == other then return true end
				current = current.Parent
			end
			return false
		end
		function self:GetPropertyChangedSignal() return signal end
		if parent then table.insert(parent.children, self) end
		return self
	end
	local place = node("DataModel", "Place")
	place.DescendantAdded, place.DescendantRemoving = signal, signal
	function place:GetService()
		return { TextDocumentDidChange = signal, TextDocumentDidOpen = signal, TextDocumentDidClose = signal, GetEditorSource = function(_, inst) return inst.Source end }
	end
	local mine = node("Script", "Main", node("ServerScriptService", "ServerScriptService", place))
	local theirs = node("LocalScript", "Rules", node("DockWidgetPluginGui", "UI Editor", node("PluginGuiService", "PluginGuiService", place)))
	node("LocalScript", "TopBar", node("CoreGui", "CoreGui", place))
	local index = loadModule("ScriptIndex", { PathResolver = { toPath = function(inst) return inst.Name end }, ScriptRevision = { get = function() return "r1" end } }, place)
	local listed = index.list(place)
	assert(#listed == 1 and listed[1] == mine, "only the place's own scripts are listed, not another plugin's or Roblox's")
	assert(index.source(theirs) == "print(1)", "a script named directly is still readable")
	assert(#index.list(place) == 1, "reading one does not add it to later listings")
end

-- ReferenceTools never calls game:GetDescendants() synchronously at load time,
-- ignores internal services, and resolves references lazily with debugId checks.
do
	local function makeSignal()
		local listeners = {}
		return {
			Connect = function(_, fn)
				table.insert(listeners, fn)
				return { Disconnect = function() end }
			end,
			Fire = function(_, ...)
				for _, fn in listeners do fn(...) end
			end,
		}
	end
	local function getDebugId(self) return self._debugId end
	local function refNode(className, name, parent, id)
		local self = {
			ClassName = className,
			Name = name,
			Parent = parent,
			children = {},
			_debugId = id,
			DescendantAdded = makeSignal(),
			DescendantRemoving = makeSignal(),
			GetDebugId = getDebugId,
		}
		function self:GetChildren() return self.children end
		function self:GetFullName()
			local parts = { self.Name }
			local cur = self.Parent
			while cur and cur.ClassName ~= "DataModel" do
				table.insert(parts, 1, cur.Name)
				cur = cur.Parent
			end
			return table.concat(parts, ".")
		end
		if parent then table.insert(parent.children, self) end
		return self
	end
	local place = refNode("DataModel", "Place", nil, "dm")
	function place:GetDescendants()
		error("ReferenceTools must not call game:GetDescendants()")
	end
	local ws = refNode("Workspace", "Workspace", place, "ws")
	local rs = refNode("ReplicatedStorage", "ReplicatedStorage", place, "rs")
	local coreGui = refNode("CoreGui", "CoreGui", place, "cg")
	local folder = refNode("Folder", "Arena", ws, "arena")
	local target = refNode("Part", "DeepBeacon", folder, "beacon-1")
	local hidden = refNode("Frame", "DeepBeaconInternal", coreGui, "cg-1")
	assert(hidden.Parent == coreGui)
	local selected = { target }
	local services = {
		RunService = { IsRunning = function() return false end },
		Selection = { Get = function() return selected end },
		ReplicatedStorage = rs,
	}
	function place:GetService(name)
		return assert(services[name], "service missing: " .. name)
	end
	local byPath = {
		["Workspace.Arena.DeepBeacon"] = target,
		["Workspace.Arena"] = folder,
		["Workspace"] = ws,
		["ReplicatedStorage"] = rs,
	}
	local refPaths = {
		toPath = function(inst) return inst:GetFullName() end,
		resolve = function(p) return byPath[p] end,
	}
	local refs = loadModule("ReferenceTools", { PathResolver = refPaths }, place, ws)
	local empty = refs.search("", 20)
	assert(#empty.items >= 2 and empty.items[1].name == "DeepBeacon" and empty.items[1].selected == true, "empty search immediately returns selected and roots")
	selected = {}
	local found = refs.search("deepbeacon", 20)
	assert(#found.items == 1 and found.items[1].name == "DeepBeacon" and found.items[1].debugId == "beacon-1", "search indexes reference roots and skips CoreGui")
	local okResolve = refs.resolve({
		{ path = "Workspace.Arena.DeepBeacon", debugId = "beacon-1" },
		{ path = "Workspace.Arena.DeepBeacon", debugId = "wrong-id" },
	})
	assert(okResolve.items[1].status == "resolved" and okResolve.items[2].status == "missing", "resolve verifies debugId identity")
	target.Name = "MovedBeacon"
	local moved = refs.resolve({ { path = "Workspace.Arena.DeepBeacon", debugId = "beacon-1" } })
	assert(moved.items[1].status == "resolved" and moved.items[1].name == "MovedBeacon", "cached debugId tracks renamed instances")
	ws.DescendantRemoving:Fire(target)
	local gone = refs.search("movedbeacon", 20)
	assert(#gone.items == 0, "removed instances leave the reference index")
	refs.unload()
end

-- CommandRouter lazy-loads modules, isolates load failures, and unloads loaded ones.
do
	local required = {}
	local unloaded = 0
	local env = table.clone(roblox)
	env.script = { Parent = setmetatable({}, { __index = function(_, key) return key end }) }
	env.game = { GetService = function() return {} end }
	env.task = task
	env.require = function(key)
		required[key] = (required[key] or 0) + 1
		if key == "CaptureTools" then
			error("CaptureService unavailable")
		end
		if key == "PathResolver" then
			return { beginSnapshot = function() end }
		end
		if key == "ReferenceTools" then
			return {
				search = function() return { items = {}, indexed = 0, query = "" } end,
				unload = function() unloaded += 1 end,
			}
		end
		return {}
	end
	local router = luau.load(fs.readFile("plugin/src/CommandRouter.luau"), {
		debugName = "CommandRouter",
		environment = env,
	})()
	assert(next(required) == nil, "CommandRouter must not eagerly require tool modules on load")
	local okSearch = router.dispatch("search_instances", { query = "" })
	assert(okSearch.success == true and required.ReferenceTools == 1, "healthy commands still load lazily and succeed")
	local badCapture = router.dispatch("capture_begin", {})
	assert(badCapture.success == false and string.find(badCapture.error or "", "CaptureTools", 1, true) ~= nil, "a broken optional module fails only its own commands")
	router.unload()
	assert(unloaded == 1, "CommandRouter.unload invokes unload() on loaded modules")
end

-- Serializer sanitizes NaN and Inf so JSON encoding never silently drops results.
do
	local nan = 0 / 0
	local v = serializer.serialize(roblox.Vector3.new(nan, math.huge, -math.huge))
	assert(v.x == 0 and v.y == 0 and v.z == 0, "non-finite Vector3 components serialize safely")
	local encoded = serde.encode("json", { n = serializer.serialize(nan), inf = serializer.serialize(math.huge), v = v })
	assert(type(encoded) == "string" and #encoded > 0, "sanitized values encode to JSON")
end

-- LuauTools.run watchdog cancels a hanging yielding snippet and rolls back its undo recording.
do
	local recordings = {}
	local env = table.clone(roblox)
	env.script = { Parent = setmetatable({}, { __index = function(_, key) return key end }) }
	env.task = task
	env.loadstring = function(src)
		return luau.load(src, { environment = { task = task } })
	end
	env.Enum = { FinishRecordingOperation = { Commit = "Commit", Cancel = "Cancel" } }
	env.game = {
		GetService = function(_, service)
			if service == "ChangeHistoryService" then
				return {
					TryBeginRecording = function(_, label) table.insert(recordings, label); return #recordings end,
					FinishRecording = function(_, id, op) recordings[id] = op end,
				}
			end
			return { Get = function() return {} end }
		end,
	}
	-- Load Recording using the same ChangeHistoryService mock
	local recEnv = table.clone(env)
	recEnv.require = function() return { GROUP_RUN_UNDO = false } end
	local rec = luau.load(fs.readFile("plugin/src/Recording.luau"), {
		debugName = "Recording",
		environment = recEnv,
	})()
	env.require = function(key)
		if key == "Recording" then return rec end
		if key == "PathResolver" then return { toPath = function(x) return tostring(x) end } end
		if key == "ValueText" then return loadModule("ValueText", {}) end
		if key == "RevertStore" then return ROUTER_STANDINS.RevertStore end
		return {}
	end
	local luauTools = luau.load(fs.readFile("plugin/src/LuauTools.luau"), {
		debugName = "LuauTools",
		environment = env,
	})()
	local fast = luauTools.run("return 42", nil, 1)
	assert(fast.success == true and fast.data.returned[1] == "42" and fast.data.blockedSeconds == nil and recordings[1] == "Commit", "normal snippets commit immediately without stall warning")
	local hung = luauTools.run("while true do task.wait(0.05) end", nil, 0.15)
	assert(hung.success == false and hung.code == "timeout" and recordings[2] == "Cancel" and string.find(hung.error, "Split very large builds", 1, true), "a yielding snippet times out and cancels its undo recording")

	-- Simulated main-thread stall reports blockedSeconds, and yielding runs emit progress heartbeats.
	local fakeClock = 0
	env.os = { clock = function() return fakeClock end }
	env.loadstring = function(src)
		return luau.load(src, { environment = { task = task, advance = function(dt) fakeClock += dt end } })
	end
	local stalledTools = luau.load(fs.readFile("plugin/src/LuauTools.luau"), {
		debugName = "LuauTools",
		environment = env,
	})()
	local progressTicks = 0
	local stallRes = stalledTools.run("advance(3.2); return 'ok'", {
		isCancelled = function() return false end,
		progress = function() progressTicks += 1 end,
	}, 5)
	assert(stallRes.success == true and stallRes.data.blockedSeconds == 3.2, "sync main-thread stalls report blockedSeconds")
	local yieldRes = stalledTools.run("for i = 1, 3 do advance(1.6); task.wait(0.01) end; return 'done'", {
		isCancelled = function() return false end,
		progress = function() progressTicks += 1 end,
	}, 20)
	assert(yieldRes.success == true and progressTicks >= 1, "long yielding snippets emit periodic progress heartbeats")
end

-- DiagnosticTools flags un-yielded Terrain voxel loops in ModuleScripts/Scripts without false positives.
do
	local fakeSources = {}
	local diagEnv = table.clone(roblox)
	diagEnv.loadstring = function(src) return luau.load(src) end
	local diagTools = loadModule("DiagnosticTools", {
		ReadTools = { readSource = function(inst) return fakeSources[inst] or "" end },
		PathResolver = { toPath = function(inst) return inst.Name end, resolve = function() return nil end },
		ScriptIndex = { list = function() return {} end },
	}, { GetService = function() return nil end })
	local badMod = roblox.Instance.new("ModuleScript")
	badMod.Name = "TerrainGen"
	fakeSources[badMod] = "local M = {}\nfunction M.build()\n\tfor i = 1, 10 do\n\t\tworkspace.Terrain:WriteVoxels(r, 4, m, o) -- task.wait()\n\tend\nend\nreturn M"
	local badDiag = diagTools.scanOne(badMod)
	local foundTerrainWarn = false
	for _, issue in badDiag.issues do
		if issue.kind == "Warning" and string.find(issue.message, "plugin is not responding", 1, true) then
			foundTerrainWarn = true
		end
	end
	assert(foundTerrainWarn, "un-yielded Terrain:WriteVoxels loop in a ModuleScript must trigger a Warning")
	local goodMod = roblox.Instance.new("ModuleScript")
	goodMod.Name = "SafeTerrainGen"
	fakeSources[goodMod] = "local M = {}\nfunction M.build()\n\tfor i = 1, 10 do\n\t\tworkspace.Terrain:WriteVoxels(r, 4, m, o)\n\t\ttask.wait()\n\tend\nend\nreturn M"
	local goodDiag = diagTools.scanOne(goodMod)
	assert(#goodDiag.issues == 0, "yielding Terrain:WriteVoxels loop produces no warning")
end

for _, name in fs.readDir("plugin/src") do
	if name:match("%.luau$") then luau.compile(fs.readFile("plugin/src/" .. name)) end
end
print("Roblox conversion, transform and plugin compilation regressions passed")
