--!nonstrict
-- LibMP is a large generated module. Do not load it on plugin startup or
-- include its initialization and retrospective analysis in frame samples.
local MicroProfile = {}
local previousTail = nil

local function library()
	local mp = require(script.Parent.LibMP)
	assert(mp.Control:IsBackendReady(), "LibMP can't reach a compatible MicroProfiler backend.")
	return mp
end

local function live(mp, callback)
	local session = assert(mp.Session.OpenFromLiveData(), "No live MicroProfiler data.")
	local ok, result = pcall(function()
		assert(session:IsValid(), "Invalid live MicroProfiler session.")
		return callback(session)
	end)
	session:Dispose()
	if not ok then error(result) end
	return result
end

local function tail(session)
	local last = session:GetFrameIdMax()
	if last <= 0 then return nil end
	local frame = assert(session:FetchFrameDesc(last), "Cannot identify the current MicroProfiler capture.")
	assert(type(frame.TickEndCpu) == "number" and frame.TickEndCpu >= 0, "Unrecognized MicroProfiler frame; capture left alone.")
	return frame.TickEndCpu
end

function MicroProfile.start()
	local mp = library()
	local existing = live(mp, tail)
	-- Studio has no query for "recording vs paused". An unfamiliar buffer
	-- belongs to someone else even if its most recent frame isn't advancing.
	assert(not existing or existing == previousTail,
		"Existing MicroProfiler data left untouched. Inspect it with performance_snapshot, view microprofiler.")
	assert(mp.Control:EnableProfiler(true), "Cannot enable the MicroProfiler.")
	local ok, enabled = pcall(function() return mp.Control:EnableCapture(true) end)
	if not ok or not enabled then
		mp.Control:EnableProfiler(false)
		error("Cannot enable MicroProfiler capture.")
	end
	return { mp = mp, afterTick = existing, active = true }
end

function MicroProfile.freeze(state)
	if not state.active then return end
	local control = state.mp.Control
	local paused, result = pcall(function() return control:EnableCapture(false) end)
	local ok, disabled = pcall(function() return control:EnableProfiler(false) end)
	state.active = false
	assert(paused and result and ok and disabled, "Check Studio: it did not confirm stopping the MicroProfiler.")
	state.frozenTick = live(state.mp, tail)
	previousTail = state.frozenTick
end

local function scopes(report, session, frame, scale, context)
	local iter = session:CreateLogIterator()
	local amounts = {}
	local steps, skipped, capped = 0, 0, false
	local ok, problem = pcall(function()
		iter:Configure({})
		iter:RewindTo(frame.FrameId, frame.FrameId)
		local state = iter:GetState()
		local deadline = os.clock() + 2
		while iter:Step() do
			steps += 1
			if steps % 256 == 0 and (os.clock() > deadline or steps >= 32768 or (context and context.isCancelled())) then
				capped = true
				report:note("MicroProfiler scope walk capped; rankings are partial.")
				break
			end
			if not state:IsExit() or state:FrameId() ~= frame.FrameId then continue end
			if state:ThreadStackIsUnderflowed() or state:ThreadStackWasOverflowed() then skipped += 1; continue end
			local entry = iter:GetCurrentThreadStackElement(state:ThreadStackDepth())
			if not entry or entry:EnterFrameId() ~= frame.FrameId then skipped += 1; continue end
			local gpu = state:IsGpuThread()
			local ticks = state:Timestamp() - entry:EnterTimestamp()
			if gpu and not (scale.TickToMsGpu and scale.TickToMsGpu > 0) then continue end
			local ms = ticks * (if gpu then scale.TickToMsGpu else scale.TickToMsCpu)
			if not (ms > 0 and ms < math.huge) then continue end
			local tid, thread = state:TimerId(), state:ThreadId()
			local key = tostring(thread) .. ":" .. tostring(tid)
			local row = amounts[key]
			if not row then
				row = { timer = tid, thread = thread, gpu = gpu, count = 0, sum = 0, max = 0 }
				amounts[key] = row
			end
			row.count += 1
			row.max = math.max(row.max, ms)
			row.sum += ms
		end
	end)
	iter:Dispose()
	if not ok then error(problem) end
	local cpu = report:section("microCpu", "ms")
	local gpu = report:section("microGpu", "ms")
	local custom = report:section("microLabels", "ms")
	local waits = report:section("microWaits", "ms")
	if capped then cpu.truncated, gpu.truncated, custom.truncated, waits.truncated = true, true, true, true end
	local sawGpu = false
	for _, row in amounts do
		local timer = session:FetchTimerDesc(row.timer)
		local thread = session:FetchThreadDesc(row.thread)
		if not timer or not thread then continue end
		local name = timer.TimerName
		local lower = name:lower()
		local section = if row.gpu then gpu elseif timer.IsUserTimer then custom
			elseif lower:find("wait") or lower:find("sleep") or lower:find("present") then waits else cpu
		if row.gpu then sawGpu = true end
		local detail = string.format("frame %d, thread %d, timer %d, %d spans, longest %.3f ms",
			frame.FrameAbsoluteId, row.thread, row.timer, row.count, row.max)
		report:add(section, name .. " / " .. thread.ThreadName, row.sum, detail)
	end
	if not sawGpu then report:note("No complete GPU spans in the selected frame. GPU cost is unknown.") end
	if custom.matched == 0 then
		report:note("No matching complete custom spans on this frame. Try another absolute frame with performance_snapshot.")
	end
	report:note(string.format("Frame %d: %d log entries; %d unmatched/cross-frame exits skipped. Inclusive spans overlap; waits grouped by name.",
		frame.FrameAbsoluteId, steps, skipped))
end

local function counters(report, session)
	local section = report:section("microCounters", "raw")
	local count = 0
	for _, id in session:FetchCounterIds() do
		count += 1
		if count > 256 then section.truncated = true; break end
		local sample = session:FetchLastCounterSample(id)
		local desc = session:FetchCounterDesc(id)
		if sample and desc and sample.FrameId > 0 then
			local name = desc.CounterName
			for _ = 1, 6 do
				if not desc.Parent or desc.Parent <= 0 then break end
				desc = session:FetchCounterDesc(desc.Parent)
				if not desc then break end
				name = desc.CounterName .. "/" .. name
			end
			report:add(section, name, sample.Value, "latest sample, local frame " .. sample.FrameId)
		end
	end
end

function MicroProfile.read(report, owned, requestedFrame, context)
	local mp = if owned then owned.mp else library()
	live(mp, function(session)
		if owned then
			assert(owned.frozenTick and tail(session) == owned.frozenTick,
				"The MicroProfiler window changed or had no frames. No unrelated scopes were attributed.")
		end
		local last = session:GetFrameIdMax()
		local first = math.max(1, session:GetFrameIdMin(), last - 31)
		assert(last >= first, "No MicroProfiler frames. Start a recording with microprofiler enabled.")
		local scale = session:FetchGlobalDesc()
		local times = report:section("microFrames", "ms")
		local intervals = {}
		local main = session:FindThreadId("*RBX Main*")
		local selected, worst, longest, mainFrame, mainMs = nil, nil, 0, nil, 0
		local paused, incomplete, previous = 0, 0, nil
		for id = first, last do
			local f = session:FetchFrameDesc(id)
			if f and f.IsPaused then paused += 1; continue end
			if not f or f.IsIncomplete or (owned and owned.afterTick and f.TickStartCpu < owned.afterTick) then
				incomplete += 1
				continue
			end
			local ms = (f.TickEndCpu - f.TickStartCpu) * scale.TickToMsCpu
			if not (ms > 0 and ms < math.huge) then incomplete += 1; continue end
			if previous and previous + 1 ~= f.FrameAbsoluteId then report:note("Gap in the MicroProfiler window.") end
			previous = f.FrameAbsoluteId
			table.insert(intervals, ms)
			report:add(times, tostring(f.FrameAbsoluteId), ms, "local frame " .. id)
			if ms > longest then worst, longest = f, ms end
			if f.FrameAbsoluteId == requestedFrame then selected = f end
			if main and ms > mainMs then
				for _, log in f.ThreadLogs or {} do
					if log.ThreadId == main and not log.IsRemoved and log.LogEntriesNum > 0 then
						mainFrame, mainMs = f.FrameAbsoluteId, ms
						break
					end
				end
			end
		end
		if not requestedFrame then selected = worst end
		assert(selected, if requestedFrame then "That frame isn't in the latest complete MicroProfiler window."
			else "No complete active MicroProfiler frames in the window.")
		table.sort(intervals)
		local median = intervals[math.ceil(#intervals / 2)]
		report.data.microWindow = {
			complete = #intervals, paused = paused, skipped = incomplete, medianMs = median,
			worstFrame = worst.FrameAbsoluteId, worstMs = longest, scopeFrame = selected.FrameAbsoluteId, mainFrame = mainFrame,
		}
		report:note(string.format("Studio-wide MicroProfiler: %d complete frames (%d paused, %d other skipped). CPU intervals include waits. Median %.3f ms, worst %.3f ms on frame %d. Scopes only for frame %d.",
			#intervals, paused, incomplete, median, longest, worst.FrameAbsoluteId, selected.FrameAbsoluteId))
		if not mainFrame then
			report:note("No readable RBX Main log in this window.")
		elseif mainFrame ~= worst.FrameAbsoluteId then
			report:note("The worst frame has no RBX Main log. Slowest frame with a main log: " .. mainFrame .. ". Do not attribute its work to the worst frame.")
		end
		scopes(report, session, selected, scale, context)
		local ok = pcall(counters, report, session)
		if not ok then report:note("MicroProfiler counters unavailable.") end
	end)
end

return MicroProfile
