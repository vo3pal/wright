--!strict
-- Incremental live-editor content index. Search pages are immutable snapshots
-- so additions, edits, or renames between pages cannot mix revisions.
local ScriptEditorService = game:GetService("ScriptEditorService")
local PathResolver = require(script.Parent.PathResolver)
local ScriptRevision = require(script.Parent.ScriptRevision)
local ScriptIndex = {}
local entries: {[Instance]: any} = {}
local connections: {RBXScriptConnection} = {}
local initialized = false
local SLICE_SECONDS = 0.004
-- Other plugins' windows and Roblox's own UI hold scripts too. They are not
-- part of the place, so listing and searching leave them out.
local OUTSIDE_PLACE: {[string]: boolean} = {CoreGui = true, CorePackages = true, PluginGuiService = true, RobloxPluginGuiService = true}
local function outsidePlace(inst: Instance): boolean
  local found, outside = pcall(function()
    local node: Instance? = inst
    while node and node.Parent ~= game do node = node.Parent end
    return node ~= nil and OUTSIDE_PLACE[node.ClassName] == true
  end)
  return found and outside
end
local function add(inst: Instance, always: boolean?)
  if not inst:IsA("LuaSourceContainer") or entries[inst] then return end
  if not always and outsidePlace(inst) then return end
  local record = {dirty = true, source = "", lines = {}, connection = nil}
  record.connection = inst:GetPropertyChangedSignal("Source"):Connect(function() record.dirty = true end)
  entries[inst] = record
end
local function remove(inst: Instance)
  local record = entries[inst]
  if record then record.connection:Disconnect(); entries[inst] = nil end
end
table.insert(connections, game.DescendantAdded:Connect(add))
table.insert(connections, game.DescendantRemoving:Connect(remove))
local editorEvents = pcall(function()
  local function changed(document: ScriptDocument)
    local success, target = pcall(function() return document:GetScript() end)
    if not success then return end
    if target and entries[target] then entries[target].dirty = true end
  end
  table.insert(connections, ScriptEditorService.TextDocumentDidChange:Connect(changed))
  table.insert(connections, ScriptEditorService.TextDocumentDidOpen:Connect(changed))
  table.insert(connections, ScriptEditorService.TextDocumentDidClose:Connect(changed))
end)

function ScriptIndex.unload()
  for _, conn in connections do
    pcall(function() conn:Disconnect() end)
  end
  table.clear(connections)
  for inst, record in entries do
    if record.connection then pcall(function() record.connection:Disconnect() end) end
    entries[inst] = nil
  end
  initialized = false
end

function ScriptIndex.list(root: Instance, context: any?): {Instance}
  if not initialized then
    local stack = {game}
    local visited = 0
    local sliceStart = os.clock()
    while #stack > 0 do
      local node = table.remove(stack)
      add(node)
      if not (node.Parent == game and OUTSIDE_PLACE[node.ClassName]) then
        for _, child in node:GetChildren() do table.insert(stack, child) end
      end
      visited += 1
      if visited % 128 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
        if context and context.isCancelled() then error("Script indexing cancelled.") end
        if context then context.progress(visited, nil, "Indexing scripts") end
        task.wait()
        sliceStart = os.clock()
      end
    end
    initialized = true
  end
  local result = {}
  local paths: {[Instance]: string} = {}
  for inst in entries do if (inst == root or inst:IsDescendantOf(root)) and not outsidePlace(inst) then table.insert(result, inst) end end
  local pathSliceStart = os.clock()
  for index, inst in result do
    paths[inst] = PathResolver.toPath(inst)
    if index % 64 == 0 and (os.clock() - pathSliceStart) >= SLICE_SECONDS then
      if context and context.isCancelled() then error("Script indexing cancelled.") end
      task.wait()
      pathSliceStart = os.clock()
    end
  end
  table.sort(result, function(a, b) return paths[a] < paths[b] end)
  return result
end
function ScriptIndex.source(inst: Instance): (string, {string}, string)
  local record = entries[inst]
  -- A script named directly is read wherever it lives.
  if not record then add(inst, true); record = entries[inst] end
  if record.dirty or not editorEvents then
    local success, source = pcall(function() return ScriptEditorService:GetEditorSource(inst :: LuaSourceContainer) end)
    record.source = if success then source else (inst :: any).Source
    record.lines = string.split(record.source, "\n")
    record.dirty = false
  end
  return record.source, record.lines, ScriptRevision.get(inst, record.source)
end
return ScriptIndex
