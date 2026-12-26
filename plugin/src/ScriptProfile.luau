--!nonstrict
-- These services are PluginSecurity. Always request the local VM's report;
-- the server and client plugins have independent connections to Wright.
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")

local ScriptProfile = {}
local MAX_JSON = 12 * 1024 * 1024
local lastStopped = nil

local function decode(payload)
	-- Decoder errors may quote parts of a raw heap or script export.
	local ok, data = pcall(HttpService.JSONDecode, HttpService, payload)
	assert(ok and type(data) == "table", "Malformed profiler JSON.")
	return data
end

local function playerFor(report)
	if report.data.target == "client" then
		return assert(Players.LocalPlayer, "The local player isn't ready.")
	end
	return nil
end

local function request(service, player, start, headerOnly)
	local payload
	local listener = service.OnNewData:Connect(function(owner, json)
		if owner == player and type(json) == "string" and not payload then payload = json end
	end)
	local ok, problem = pcall(function()
		if start then
			if player then service:ClientStart(player, 1000) else service:ServerStart(1000) end
		end
		if player then service:ClientRequestData(player) else service:ServerRequestData() end
		local deadline = os.clock() + 3
		while not payload and os.clock() < deadline do task.wait() end
	end)
	listener:Disconnect()
	if not ok then error(problem) end
	assert(payload, "Timed out waiting for local script CPU data.")
	-- A long session can exceed the decode budget. Read just the known v2
	-- header for the ownership check, so even then we can stop our sampler.
	if headerOnly then
		local begin, finish = payload:sub(1, 256):match('^%s*{%s*"Version"%s*:%s*2%s*,%s*"SessionStartTime"%s*:%s*(%d+)%s*,%s*"SessionEndTime"%s*:%s*(%d+)%s*[,}]')
		if begin then return { SessionStartTime = tonumber(begin), SessionEndTime = tonumber(finish) } end
	end
	assert(#payload <= MAX_JSON, "Script profile exceeds 12 MiB. Use a shorter recording.")
	-- OnNewData emits the documented 1-based export. DeserializeJSON changes
	-- its shape, including the session timestamps used to check ownership.
	local data = decode(payload)
	assert(data.Version == 2 and type(data.SessionStartTime) == "number"
		and type(data.SessionEndTime) == "number", "Unsupported Script Profiler format.")
	return data
end

local function stop(cpu)
	if cpu.player then cpu.service:ClientStop(cpu.player) else cpu.service:ServerStop() end
end

function ScriptProfile.start(report)
	local player = playerFor(report)
	local service = game:GetService("ScriptProfilerService")
	local existing = request(service, player, false, true)
	assert(existing.SessionStartTime == 0 or (existing.SessionStartTime == lastStopped and existing.SessionEndTime > 0),
		"The Script Profiler already has another session. Its data was left alone.")
	local cpu = { service = service, player = player }
	local before = DateTime.now().UnixTimestampMillis
	local ok, started = pcall(request, service, player, true, true)
	if not ok then ok, started = pcall(request, service, player, false, true) end
	assert(ok and started.SessionStartTime > 0 and started.SessionStartTime >= before - 5 and started.SessionEndTime == 0,
		"Could not verify Script Profiler startup. Check its state in Studio.")
	cpu.start = started.SessionStartTime
	return cpu
end

local function functionName(f)
	local source = if f.Source and f.Source ~= "" then f.Source else "[engine]"
	return source .. ":" .. tostring(f.Line or "?") .. " " .. (f.Name or "(anonymous)")
end

-- Nodes describe calls, not functions. Subtract children on each call node
-- before combining repeated calls to a function, including recursive calls.
function ScriptProfile.summarize(report, data)
	local elapsed = data.SessionEndTime - data.SessionStartTime
	local nodes, functions = data.Nodes, data.Functions
	assert(elapsed > 0 and type(nodes) == "table" and type(functions) == "table" and type(data.Categories) == "table",
		"No complete Script Profiler session.")
	assert(#nodes <= 50000 and #functions <= 30000 and #data.Categories <= 5000,
		"Script call graph exceeds the analysis budget. Record a shorter replay.")
	for _, f in functions do
		assert(type(f) == "table" and (not f.Name or type(f.Name) == "string") and (not f.Source or type(f.Source) == "string")
			and (not f.Flags or type(f.Flags) == "number") and (not f.TotalDuration or type(f.TotalDuration) == "number"),
			"Malformed script function metadata.")
	end
	report.data.scriptWindow = { startMs = data.SessionStartTime, endMs = data.SessionEndTime, frequencyHz = 1000 }
	local direct = report:section("scriptSelf", "ms/s")
	local inclusive = report:section("scriptCpu", "ms/s")
	local stacks = report:section("scriptStacks", "ms/s")
	local engine = report:section("engineCpu", "ms/s")
	local selfUs, visited = {}, {}
	local function walk(id, functionId, path, depth)
		local node = nodes[id]
		if type(id) ~= "number" or id < 1 or id % 1 ~= 0 or type(node) ~= "table" or visited[id] or depth > 64
			or type(node.TotalDuration) ~= "number" or not (node.TotalDuration >= 0 and node.TotalDuration < math.huge) then return false end
		visited[id] = true
		local childIds, functionIds = node.NodeIds or {}, node.FunctionIds or {}
		if type(childIds) ~= "table" or type(functionIds) ~= "table" or #childIds ~= #functionIds then return false end
		local own = node.TotalDuration
		for i, child in childIds do
			local fid = functionIds[i]
			local f = functions[fid]
			if type(fid) ~= "number" or fid < 1 or fid % 1 ~= 0 or not f or not nodes[child] then return false end
			local name = report:clean(functionName(f), 150)
			local nextPath = path .. " > " .. name
			if #nextPath > 300 then nextPath = "..." .. nextPath:sub(utf8.offset(nextPath, 0, #nextPath - 296)) end
			if not walk(child, fid, nextPath, depth + 1) then return false end
			own -= nodes[child].TotalDuration
		end
		if own < 0 then return false end
		if functionId and own > 0 then
			selfUs[functionId] = (selfUs[functionId] or 0) + own
			if bit32.band(functions[functionId].Flags or 0, 2) == 0 then
				report:add(stacks, functionName(functions[functionId]), own / elapsed, path)
			end
		end
		return true
	end
	for _, category in data.Categories do
		if type(category) ~= "table" or not walk(category.NodeId, nil, category.Name or "(category)", 0) then
			direct.truncated, stacks.truncated = true, true
			report:note("Invalid or deep script call tree; self costs and call paths are partial.")
		end
	end
	for i, f in functions do
		if bit32.band(f.Flags or 0, 2) ~= 0 then continue end
		local name = functionName(f)
		local gameSource = f.Source and f.Source ~= "[C]" and f.Source ~= ""
		if gameSource and selfUs[i] then
			report:add(direct, name, selfUs[i] / elapsed, string.format("%.2f ms self", selfUs[i] / 1000))
		end
		if f.TotalDuration and f.TotalDuration > 0 then
			report:add(if gameSource then inclusive else engine, name, f.TotalDuration / elapsed,
				string.format("%.2f ms inclusive", f.TotalDuration / 1000))
		end
	end
	if #functions == 0 then report:note("No script CPU samples. Record longer or exercise the feature.") end
	report:note(string.format("Script CPU: %d ms at 1 kHz. Self excludes callees; inclusive times overlap. Plugin functions excluded.", elapsed))
end

function ScriptProfile.finish(cpu, report)
	local ok, current = pcall(request, cpu.service, cpu.player, false, true)
	if not ok then ok, current = pcall(request, cpu.service, cpu.player, false, true) end
	assert(ok, "Could not verify Script Profiler ownership; check its state in Studio.")
	if current.SessionStartTime ~= cpu.start or current.SessionEndTime ~= 0 then
		error("The script session changed or was stopped externally; no other session was stopped.")
	end
	stop(cpu)
	lastStopped = cpu.start
	if not report then return end
	local data = request(cpu.service, cpu.player)
	assert(data.SessionStartTime == cpu.start, "Unrelated Script Profiler data discarded.")
	ScriptProfile.summarize(report, data)
end

-- Table keys and arbitrary string values can contain game or player data.
-- Only include structural hops and function source locations in pinning paths.
local function pathLabel(path)
	local hops = {}
	for _, step in path or {} do
		if #hops >= 8 then break end
		local location = step:match("^from function '([^']+:%d+ =[^']+)'") or step:match("^from proto '([^']+:%d+ =[^']+)'")
		if location and step:find("upvalue", 1, true) then location ..= " (upvalue)" end
		table.insert(hops, location or step:match("^from (%a+)") or "?")
	end
	return table.concat(hops, " <- ")
end

function ScriptProfile.heap(report)
	local service = game:GetService("HeapProfilerService")
	local player = playerFor(report)
	local json = if player then service:ClientRequestDataAsync(player) else service:ServerRequestDataAsync()
	assert(type(json) == "string" and #json <= MAX_JSON, "Missing heap report or report over 12 MiB.")
	local data = decode(json)
	local heap, refs = data.Report, data.Refs
	assert(heap and heap.Version == 1 and heap.Graph and type(heap.Graph.TotalSize) == "number"
		and refs and refs.Version == 2, "Unsupported heap report format.")
	for group, entries in { heapTypes = heap.TagBreakdown, categories = heap.MemcatBreakdown, userdata = heap.UserdataBreakdown } do
		local section = report:section(group, "bytes")
		for i, row in entries do
			if i > 20000 then section.truncated = true; break end
			report:add(section, row.Name, row.Size, tostring(row.Count) .. " entries")
		end
	end
	local graph = report:section("ownership", "bytes", heap.Graph.TotalSize)
	local count = 0
	local function visit(node, path, depth)
		if depth > 32 or count >= 20000 then graph.truncated = true; return end
		count += 1
		-- Do not publish arbitrary field names from the graph.
		local name = if node.Name:match(":%d+ =") or node.Name == "registry" then node.Name else "[field]"
		local nextPath = report:clean(path .. " > " .. name)
		report:add(graph, nextPath, node.TotalSize, tostring(node.Size) .. " bytes direct")
		for _, child in node.Children or {} do
			visit(child, nextPath, depth + 1)
			if count >= 20000 then graph.truncated = true; break end
		end
	end
	for _, child in heap.Graph.Children or {} do
		visit(child, "root", 1)
		if count >= 20000 then graph.truncated = true; break end
	end
	for group, entries in { roots = refs.Roots, unparented = refs.UnparentedReferences } do
		local section = report:section(group, "instances")
		for i, row in entries do
			if i > 20000 then section.truncated = true; break end
			report:add(section, row.Name, row.Instances, tostring(row.Count) .. " references; " .. pathLabel(row.Paths and row.Paths[1]))
		end
	end
	report:note("Heap after full GC. Ownership sizes overlap. One masked path per reference group; roots are not necessarily unparented.")
end

return ScriptProfile
