--!nonstrict
local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local Stats = game:GetService("Stats")
local PlaytestTools = require(script.Parent.PlaytestTools)
local ProfileReport = require(script.Parent.ProfileReport)
local ProfileSnapshot = require(script.Parent.ProfileSnapshot)
local MicroProfile = require(script.Parent.MicroProfile)
local ScriptProfile = require(script.Parent.ScriptProfile)

local ProfileTools = {}
local MAX_FRAMES = 12000
local MAX_SECONDS = 120
local current = nil
local busy = false
local launchChecked = false

local function fail(code, message)
	return { success = false, code = code, error = message }
end

local function result(data)
	if #HttpService:JSONEncode(data) > 4 * 1024 * 1024 then
		return fail("profile_too_large", "Profile too large. Narrow the scope or shorten the recording.")
	end
	return { success = true, data = data }
end

local function optional(report, label, fn, ...)
	local ok, value = pcall(fn, ...)
	if ok then return value end
	report:note(label .. " unavailable: " .. tostring(value))
	return nil
end

local function elapsed(state)
	return state.report.data.elapsedMs or math.round((os.clock() - (state.started or os.clock())) * 1000)
end

local function status(state)
	return result({
		target = state.report.data.target, state = state.status, id = state.id, elapsedMs = elapsed(state),
		frames = #state.report.data.frames, reason = state.report.data.reason, notes = state.report.data.notes,
		scripts = state.report.data.scripts, microprofiler = state.report.data.microprofiler,
		microFrozen = state.micro and state.micro.frozenTick ~= nil,
	})
end

local function expire(id)
	if current and current.id == id and current.status == "ready" then current = nil end
end

local function finish(state, reason)
	if state.status ~= "recording" and state.status ~= "starting" then return end
	state.status = "finishing"
	local report = state.report
	local data = report.data
	data.elapsedMs, data.reason = elapsed(state), reason
	for _, connection in state.connections do connection:Disconnect() end
	table.clear(state.connections)
	if state.micro then optional(report, "MicroProfiler stop", MicroProfile.freeze, state.micro) end
	if reason ~= "cancelled" then
		table.insert(data.readings, ProfileSnapshot.stats(report, data.elapsedMs, false))
	end
	if state.cpu then
		optional(report, "Script CPU", ScriptProfile.finish, state.cpu, if reason ~= "cancelled" then report else nil)
		state.cpu = nil
	end
	if reason == "cancelled" then return end
	for action, classes in state.churn do
		local section = report:section(action, "events", 0)
		for class, item in classes do
			section.total += item.count
			report:add(section, class, item.count, item.example)
		end
	end
	state.status = "ready"
	-- A forgotten recording stops consuming CPU and is then discarded even
	-- if the model never asks for it. The timer retains just the opaque id.
	task.delay(120, expire, state.id)
end

function ProfileTools.disconnect()
	local state = current
	current = nil
	if state then finish(state, "cancelled") end
end

local function deadline(id)
	if current and current.id == id then finish(current, "time limit") end
end

local function connect(state, event, callback)
	table.insert(state.connections, event:Connect(callback))
end

local function churn(state, action, inst)
	local classes = state.churn[action]
	local class = inst.ClassName
	if not classes[class] then
		local ok, path = pcall(inst.GetFullName, inst)
		classes[class] = { count = 0, example = if ok then state.report:clean(path) else nil }
	end
	classes[class].count += 1
end

local function timeMs(key)
	return Stats[key] * 1000
end

local function start(p, context)
	if current then return fail("profile_busy", "There is already a recording on this side. Stop or cancel it first.") end
	if type(p.seconds) ~= "number" or not (p.seconds >= 1 and p.seconds <= MAX_SECONDS)
		or type(p.budgetMs) ~= "number" or not (p.budgetMs >= 1 and p.budgetMs <= 100)
		or (p.spikeMs ~= nil and (type(p.spikeMs) ~= "number" or not (p.spikeMs >= 10 and p.spikeMs <= 5000))) then
		return fail("invalid_arguments", "Invalid recording time, frame budget or spike threshold.")
	end
	local client = p.target == "client"
	local report = ProfileReport.new(p.target, "recording", p.match)
	local data = report.data
	data.budgetMs, data.frames, data.readings, data.marks = p.budgetMs, {}, {}, {}
	local state = {
		id = p.id, report = report, connections = {}, churn = { added = {}, removed = {} }, status = "starting",
	}
	current = state
	if p.microprofiler then state.micro = optional(report, "MicroProfiler", MicroProfile.start) end
	if current == state and p.scripts then state.cpu = optional(report, "Script CPU", ScriptProfile.start, report) end
	if current ~= state or (context and context.isCancelled()) then
		if current == state then current = nil end
		-- An asynchronous profiler initialization may have just returned after a disconnect.
		if state.micro then pcall(MicroProfile.freeze, state.micro) end
		if state.cpu then pcall(ScriptProfile.finish, state.cpu) end
		return fail("cancelled", "Recording start cancelled.")
	end
	data.microprofiler, data.scripts = state.micro ~= nil, state.cpu ~= nil
	local fields = { "HeartbeatTime", "PhysicsStepTime" }
	if client then
		table.insert(fields, "RenderCPUFrameTime")
		table.insert(fields, "RenderGPUFrameTime")
	end
	table.insert(data.readings, ProfileSnapshot.stats(report, 0, false))
	state.started, state.status = os.clock(), "recording"
	connect(state, game.DescendantAdded, function(inst) churn(state, "added", inst) end)
	connect(state, game.DescendantRemoving, function(inst) churn(state, "removed", inst) end)
	local warm = false
	local nextReading = 1000
	local threshold = p.spikeMs or math.max(50, p.budgetMs * 2)
	local freezeAt
	connect(state, if client then RunService.PreRender else RunService.Heartbeat, function(dt)
		if state.status ~= "recording" then return end
		-- The first interval includes time before this call, e.g. a cold LibMP load.
		if not warm then warm = true; return end
		if not (dt > 0 and dt < math.huge) then return end
		local at = elapsed(state)
		local sample = { at, dt * 1000 }
		for i, key in fields do
			local ok, ms = pcall(timeMs, key)
			sample[i + 2] = if ok and ms > 0 and ms < math.huge then ms else -1
		end
		table.insert(data.frames, sample)
		if state.micro and state.micro.active then
			if freezeAt and #data.frames >= freezeAt then
				optional(report, "MicroProfiler stop", MicroProfile.freeze, state.micro)
			elseif not freezeAt and #data.frames >= 8 and sample[2] >= threshold then
				freezeAt = #data.frames + 5
				report:note(string.format("MicroProfiler trigger: %.2f ms interval at %d ms. Freezing after five more intervals.", sample[2], at))
			end
		end
		if #data.frames >= MAX_FRAMES then finish(state, "sample limit"); return end
		if at >= nextReading and #data.readings <= MAX_SECONDS then
			nextReading = at + 1000
			table.insert(data.readings, ProfileSnapshot.stats(report, at, false))
		end
	end)
	task.delay(p.seconds, deadline, state.id)
	return status(state)
end

local function handle(p, context)
	local role = PlaytestTools.role()
	if p.target ~= role then return fail("wrong_data_model", "Profile target does not match this Studio DataModel.") end
	if role ~= "edit" and (not p.sessionId or p.sessionId ~= PlaytestTools.getSessionId()) then
		return fail("playtest_ended", "That playtest is not running here.")
	end
	if p.action == "snapshot" or p.action == "heap" then
		local kind = if p.action == "heap" then "heap" else p.view
		if current and kind ~= "stats" then
			return fail("profile_busy", "Stop the recording before an expensive snapshot; it would skew the result.")
		end
		local report = ProfileReport.new(role, kind, p.match)
		if kind == "inventory" and role == "edit" then
			ProfileSnapshot.inventory(report, p.root, context)
		elseif kind == "microprofiler" then
			MicroProfile.read(report, nil, p.frame, context)
		elseif kind == "heap" and p.action == "heap" and role ~= "edit" then
			if not PlaytestTools.testArgs() then return fail("no_playtest", "Heap walks require a Wright-launched playtest.") end
			ScriptProfile.heap(report)
		elseif kind == "stats" or kind == "memory" or kind == "scene" then
			report.data.readings = { ProfileSnapshot.stats(report, 0, true) }
			if kind ~= "stats" then ProfileSnapshot.scene(report, context, p.section) end
		else
			return fail("invalid_arguments", "Unsupported profile view or target.")
		end
		return result(report.data)
	end
	if role == "edit" then return fail("no_playtest", "Recording requires a running playtest.") end
	if type(p.id) ~= "string" or #p.id == 0 or #p.id > 80 then return fail("invalid_arguments", "Missing recording id.") end
	if p.action == "start" then
		if not PlaytestTools.testArgs() then return fail("no_playtest", "Use a Wright-launched playtest for recording.") end
		return start(p, context)
	end
	local state = current
	if not state or state.id ~= p.id then return fail("profile_expired", "The recording expired, disconnected or belongs to another run.") end
	if p.action == "status" then return status(state) end
	if p.action == "cancel" then
		ProfileTools.disconnect()
		return result({ target = role, id = p.id, state = "cancelled" })
	end
	if p.action == "mark" then
		if state.status ~= "recording" then return fail("profile_finished", "Sampling ended. Call stop to read it.") end
		local marks = state.report.data.marks
		if #marks >= 32 or type(p.label) ~= "string" or p.label == "" then return fail("invalid_arguments", "Use up to 32 named marks.") end
		table.insert(marks, { label = state.report:clean(p.label, 96), atMs = elapsed(state), frame = #state.report.data.frames })
		return status(state)
	end
	if p.action ~= "stop" then return fail("invalid_arguments", "Unsupported profiler action.") end
	finish(state, "stopped")
	local untilTime = os.clock() + 8
	while state.status == "finishing" and current == state and os.clock() < untilTime do task.wait() end
	if current ~= state or state.status ~= "ready" then return fail("profile_expired", "Could not finalize that recording.") end
	current = nil
	if state.micro then optional(state.report, "MicroProfiler", MicroProfile.read, state.report, state.micro, nil, context) end
	return result(state.report.data)
end

function ProfileTools.run(p, context)
	if busy then return fail("profile_busy", "Another profiler command is still running on this side.") end
	if type(p) ~= "table" then return fail("invalid_arguments", "Expected a profile request.") end
	local before = current
	busy = true
	local ok, value = pcall(handle, p, context)
	busy = false
	if context and context.isCancelled() then
		if current and current ~= before and p.action == "start" then ProfileTools.disconnect() end
		return fail("cancelled", "Profiling cancelled.")
	end
	if ok then return value end
	if current and p.id == current.id and (current ~= before or p.action == "stop") then ProfileTools.disconnect() end
	return fail("profile_unavailable", "Studio profiling unavailable: " .. tostring(value):sub(1, 300))
end

-- Arm only lightweight counters from StudioTestService args, never a global
-- profiler. Capture the loading window even before the server has the bridge.
function ProfileTools.onLaunch()
	if launchChecked then return end
	launchChecked = true
	local args = PlaytestTools.testArgs()
	local role = PlaytestTools.role()
	if args and (args.profile == role or args.profile == "both") then
		ProfileTools.run({
			action = "start", target = role, sessionId = args.sessionId, id = args.sessionId,
			seconds = MAX_SECONDS, budgetMs = 1000 / 60,
		})
	end
end

return ProfileTools
