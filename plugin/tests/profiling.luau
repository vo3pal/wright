-- Called by selftest.smoke.luau. Exercise the plugin's actual collectors, not
-- the host mock's synthetic readings, with a deterministic clock and signals.
local serde = require("@lune/serde")

local function signal()
	local hooks = {}
	return {
		Connect = function(_, fn)
			hooks[fn] = true
			return { Disconnect = function() hooks[fn] = nil end }
		end,
		fire = function(...)
			for fn in hooks do fn(...) end
		end,
		idle = function() return next(hooks) == nil end,
	}
end

return function(loadModule, services, check)
	local http = {
		JSONEncode = function(_, value) return serde.encode("json", value) end,
		JSONDecode = function(_, value) return serde.decode("json", value) end,
	}
	local player = { Name = "FixturePlayer", DisplayName = "Display Name", UserId = 8382938 }
	local players = { LocalPlayer = player, GetPlayers = function() return { player } end }
	local clock, scheduled = 0, {}
	local run = { PreRender = signal(), Heartbeat = signal() }
	local cpu = { OnNewData = signal() }
	local stats = { MemoryTrackingEnabled = false, InstanceCount = 45, HeartbeatTime = 0.002, RenderCPUFrameTime = 0.003 }
	local scene, heap = {}, {}
	local game = services({
		Players = players, RunService = run, Stats = stats, HttpService = http, SceneAnalysisService = scene,
		ScriptProfilerService = cpu, HeapProfilerService = heap,
	})
	game.DescendantAdded, game.DescendantRemoving = signal(), signal()
	local env = {
		game = game,
		DateTime = { now = function() return { UnixTimestampMillis = 10000 + clock * 1000 } end },
		os = { clock = function() return clock end },
		task = {
			wait = function() clock += 0.1 end,
			delay = function(seconds, fn, id) table.insert(scheduled, function() clock += seconds; fn(id) end) end,
		},
	}
	local Report = loadModule("ProfileReport", env)
	local Snapshot = loadModule("ProfileSnapshot", env, { PathResolver = {}, ScriptTools = {} })
	local Scripts = loadModule("ScriptProfile", env)
	local report = Report.new("server", "memory")
	local reading = Snapshot.stats(report, 0, true)
	check("server work isn't render cost", reading.stats.HeartbeatMs == 2 and not reading.stats.RenderCpuMs)
	check("unavailable tags are not zero", reading.memoryTracking == false and next(reading.memory) == nil)
	check("display names, user IDs and paths of departed players are masked",
		report:clean("Display Name 8382938 Players.Departed") == "<player> <player> Players.<player>")
	local missing = Report.new("client", "scene")
	local success, problem = pcall(Snapshot.scene, missing, nil, "audio")
	check("missing provider is explicit, not an empty measurement", not success and problem:find("audio unavailable") and not missing.data.sections.audio)
	function scene:GetAudioMemoryAsync()
		return { Size = 4096, Children = { { Name = "shared", Size = 4096, Owners = { { Name = "A" }, { Name = "B" } } } } }
	end
	local assets = Report.new("client", "scene")
	Snapshot.scene(assets, nil, "audio")
	local audio = assets.data.sections.audio
	check("a shared sound is one cost with two owners", audio.total == 4096 and #audio.rows == 1 and audio.rows[1].detail == "2 owners: A, B")
	local function owner(name, count)
		return { Name = name, Children = { { Name = "Folder", Size = count } } }
	end
	function scene:GetUnparentedInstancesAsync()
		local rows = { owner("Players.FixturePlayer.Work", 450) }
		for i = 1, 120 do table.insert(rows, owner("ServerScriptService.Load" .. i, i)) end
		table.insert(rows, owner("Players.Another.Work", 1))
		return { Children = rows, Size = 7711 }
	end
	Snapshot.scene(report, nil, "retained")
	local held = report.data.sections.retained
	check("ranked rows and whole-view totals are bounded", held.truncated and #held.rows == 120 and held.matched == 122 and held.total == 7711)
	check("a masked owner colliding below the cut is ambiguous", held.rows[1].name == "Players.<player>.Work / Folder" and held.rows[1].ambiguous)
	local single = Report.new("client", "memory", "load1 /")
	Snapshot.scene(single, nil, "retained")
	check("filter precedes ranking", single.data.sections.retained.rows[1].value == 1 and single.data.sections.retained.total == 7711)

	-- Each occurrence of a recursive function has a different child cost.
	local export = {
		Version = 2, SessionStartTime = 5000, SessionEndTime = 6000,
		Categories = { { NodeId = 1, Name = "Game" } },
		Nodes = {
			{ TotalDuration = 13000, NodeIds = { 2, 5 }, FunctionIds = { 1, 3 } },
			{ TotalDuration = 10000, NodeIds = { 3 }, FunctionIds = { 1 } },
			{ TotalDuration = 4000, NodeIds = { 4 }, FunctionIds = { 2 } },
			{ TotalDuration = 2000 }, { TotalDuration = 3000 },
		},
		Functions = {
			{ Name = "draw", Line = 42, Source = "Players.FixturePlayer.PlayerScripts.UI", Flags = 0, TotalDuration = 10000 },
			{ Name = "sort", Source = "[C]", TotalDuration = 2000 },
			{ Name = "pluginNoise", Flags = 2, Source = "Plugin", TotalDuration = 3000 },
		},
	}
	local scriptReport = Report.new("client", "recording")
	Scripts.summarize(scriptReport, export)
	local sections = scriptReport.data.sections
	check("self ms/s exclude callees and accumulate recursion", sections.scriptSelf.rows[1].value == 8 and sections.scriptCpu.rows[1].value == 10)
	check("plugin costs are excluded, native costs separated", #sections.scriptCpu.rows == 1 and sections.engineCpu.rows[1].value == 2)
	check("masked script and source line survive", sections.scriptSelf.rows[1].name == "Players.<player>.PlayerScripts.UI:42 draw")
	export.Nodes[3].NodeIds[1] = 2
	Scripts.summarize(scriptReport, export)
	check("corrupt call tree doesn't invent self work", sections.scriptSelf.truncated and #sections.scriptSelf.rows == 0)
	export.Nodes[3].NodeIds[1] = 4
	local starts, stops = 0, 0
	function cpu:ServerRequestData() self.OnNewData.fire(nil, http:JSONEncode(export)) end
	function cpu:ServerStart(hz)
		assert(hz == 1000)
		starts += 1
		export.SessionStartTime, export.SessionEndTime = env.DateTime.now().UnixTimestampMillis, 0
	end
	function cpu:ServerStop() stops += 1; export.SessionEndTime = env.DateTime.now().UnixTimestampMillis end
	check("a user's completed script profile is not overwritten", not pcall(Scripts.start, report) and starts == 0)
	export.SessionStartTime, export.SessionEndTime = 0, 0
	local owned = Scripts.start(report)
	export.SessionStartTime += 1
	check("no stop if the user replaced the script session", not pcall(Scripts.finish, owned, report) and stops == 0 and cpu.OnNewData.idle())

	function heap:ServerRequestDataAsync()
		return http:JSONEncode({
			Report = { Version = 1, Graph = { TotalSize = 2048, Children = {
				{ Name = "draw:42 =Players.FixturePlayer.PlayerScripts.UI", Size = 20, TotalSize = 512,
					Children = { { Name = "privateKey", Size = 492, TotalSize = 492 } } },
			} } },
			Refs = { Version = 2, Roots = { { Name = "UI (Frame)", Count = 2, Instances = 17, Paths = {
				{ "from table field 'privateKey'", "from function 'draw:42 =Players.FixturePlayer.PlayerScripts.UI' upvalue 'privateKey'" },
			} } } },
		})
	end
	local heapReport = Report.new("server", "heap")
	Scripts.heap(heapReport)
	local serialized = http:JSONEncode(heapReport.data)
	check("only structural hops, not game table keys or players, leave Studio",
		not serialized:find("privateKey") and not serialized:find("FixturePlayer") and serialized:find("upvalue") and serialized:find("draw:42"))
	function heap:ServerRequestDataAsync() return '{"privateKey":' end
	local decoded, err = pcall(Scripts.heap, Report.new("server", "heap"))
	check("invalid JSON never echoes a heap payload", not decoded and err:find("Malformed profiler JSON") and not err:find("privateKey"))

	local tail, toggles, disposed = 50, 0, 0
	local control = {
		IsBackendReady = function() return true end,
		EnableProfiler = function() toggles += 1; return true end,
		EnableCapture = function() toggles += 1; return true end,
	}
	local session = {
		IsValid = function() return true end,
		GetFrameIdMax = function() return if tail then 1 else 0 end,
		FetchFrameDesc = function() return { TickEndCpu = tail } end,
		Dispose = function() disposed += 1 end,
	}
	local mp = { Control = control, Session = { OpenFromLiveData = function() return session end } }
	local Micro = loadModule("MicroProfile", env, { LibMP = mp })
	check("unfamiliar MicroProfiler window is left alone", not pcall(Micro.start) and toggles == 0 and disposed == 1)
	tail = nil
	local first = Micro.start()
	tail = 100
	Micro.freeze(first)
	Micro.freeze(first)
	check("freeze is idempotent", not first.active and toggles == 4)
	local second = Micro.start()
	check("a new capture excludes our prior frames", second.afterTick == 100)
	tail = 200
	Micro.freeze(second)
	tail = 300
	check("a changed window is neither attributed nor overwritten",
		not pcall(Micro.read, report, second) and not pcall(Micro.start) and toggles == 8 and disposed == 7)

	-- A slow complete frame need not have a usable main log. Do not silently
	-- substitute spans from a different frame or report waits as CPU work.
	local frames = {
		{ IsPaused = true }, { IsIncomplete = true },
		{ FrameId = 3, FrameAbsoluteId = 43, TickStartCpu = 0, TickEndCpu = 16,
			ThreadLogs = { { ThreadId = 1, LogEntriesNum = 12 } } },
		{ FrameId = 4, FrameAbsoluteId = 44, TickStartCpu = 16, TickEndCpu = 90 },
	}
	local spans = {
		{ name = "Update", duration = 5 }, { name = "Present", duration = 8 },
		{ name = "Effect", duration = 2, custom = true }, { name = "Draw", duration = 7, gpu = true },
		{ name = "Unmatched", duration = 80, from = 2 },
	}
	function session:GetFrameIdMin() return 1 end
	function session:GetFrameIdMax() return #frames end
	function session:FetchFrameDesc(id) return frames[id] end
	function session:FetchGlobalDesc() return { TickToMsCpu = 1, TickToMsGpu = 0.5 } end
	function session:FindThreadId() return 1 end
	function session:FetchThreadDesc() return { ThreadName = "worker" } end
	function session:FetchTimerDesc(id) return { TimerName = spans[id].name, IsUserTimer = spans[id].custom } end
	function session:FetchCounterIds() return {} end
	local iterClosed = 0
	function session:CreateLogIterator()
		local index, frame = 0, nil
		local iter = {}
		function iter:Configure() end
		function iter:RewindTo(first, last) assert(first == last); frame = first end
		function iter:GetState() return self end
		function iter:Step() index += 1; return frame == 4 and spans[index] ~= nil end
		function iter:IsExit() return true end
		function iter:FrameId() return frame end
		function iter:ThreadStackIsUnderflowed() return false end
		function iter:ThreadStackWasOverflowed() return false end
		function iter:ThreadStackDepth() return 0 end
		function iter:GetCurrentThreadStackElement() return self end
		function iter:EnterFrameId() return spans[index].from or frame end
		function iter:IsGpuThread() return spans[index].gpu end
		function iter:Timestamp() return spans[index].duration end
		function iter:EnterTimestamp() return 0 end
		function iter:TimerId() return index end
		function iter:ThreadId() return 2 end
		function iter:Dispose() iterClosed += 1 end
		return iter
	end
	local passive = Report.new("client", "microprofiler")
	Micro.read(passive)
	local window, groups = passive.data.microWindow, passive.data.sections
	check("only complete active CPU intervals compete", window.complete == 2 and window.paused == 1 and window.skipped == 1 and window.worstMs == 74)
	check("missing main log cannot misattribute a different frame", window.scopeFrame == 44 and window.mainFrame == 43)
	check("complete scopes, waits, custom and GPU use the right clock",
		#groups.microCpu.rows == 1 and groups.microCpu.rows[1].value == 5 and groups.microWaits.rows[1].value == 8
		and groups.microLabels.rows[1].value == 2 and groups.microGpu.rows[1].value == 3.5)
	Micro.read(passive, nil, 43)
	check("a passive follow-up on a frame with no spans still releases the iterator", passive.data.microWindow.scopeFrame == 43
		and #passive.data.sections.microLabels.rows == 0 and iterClosed == 2 and toggles == 8)
	check("an unavailable absolute frame fails without changing the capture", not pcall(Micro.read, passive, nil, 41) and toggles == 8)

	local sessionId = "launch"
	local args = { sessionId = sessionId, profile = "both" }
	local playtest = {
		role = function() return "server" end, getSessionId = function() return sessionId end, testArgs = function() return args end,
	}
	local tools = loadModule("ProfileTools", env, {
		ProfileReport = Report, ProfileSnapshot = Snapshot, ScriptProfile = Scripts, MicroProfile = Micro, PlaytestTools = playtest,
	})
	local ws = loadModule("WSClient", env, {
		Config = { PROTOCOL_VERSION = 6 }, PlaytestTools = playtest, ProfileTools = tools, Recording = {},
	})
	local peer = { _peer = true, _identity = { projectId = "place:1", connectionEpoch = "current", dataModelId = "model" } }
	local function allowed(command, target, project, session)
		return ws._validateTarget(peer, {
			target = peer._identity, command = command, operationId = "op", protocolVersion = 6,
			params = { target = target, sessionId = session, projectId = project },
		}) == nil
	end
	playtest.role = function() return "client" end
	check("client peer is not a general command channel", not allowed("runtime_eval") and not allowed("run_luau") and not allowed("capture_read"))
	check("client accepts only this project's matching profile", allowed("performance", "client", "place:1", sessionId)
		and not allowed("performance", "client", "place:1", "stale") and not allowed("performance", "client", "place:2", sessionId)
		and not allowed("performance", "server", "place:1", sessionId))
	playtest.role = function() return "edit" end
	check("edit peer only serves screenshots", allowed("capture_read") and not allowed("performance") and not allowed("run_luau"))
	playtest.role = function() return "server" end
	local function command(action, id, context)
		return tools.run({ target = "server", action = action, sessionId = sessionId, id = id, label = "open",
			seconds = 3, budgetMs = 16, scripts = true, microprofiler = true }, context)
	end
	tools.onLaunch()
	tools.onLaunch()
	check("startup recording is cheap and armed once", starts == 1 and #scheduled == 1 and not run.Heartbeat.idle() and run.PreRender.idle())
	check("another recording is refused", command("start", "intruder").code == "profile_busy")
	command("start", sessionId, { isCancelled = function() return true end })
	check("a cancelled duplicate start cannot tear down the original", command("status", sessionId).data.state == "recording")
	check("the wrong ID cannot cancel it", command("cancel", "intruder").code == "profile_expired")
	check("the wrong side cannot stop it", tools.run({ target = "client", action = "stop", sessionId = sessionId, id = sessionId }).code == "wrong_data_model")
	check("a stale session cannot stop it", tools.run({ target = "server", action = "stop", sessionId = "old", id = sessionId }).code == "playtest_ended")
	run.Heartbeat.fire(0.3)
	run.Heartbeat.fire(0.016)
	command("mark", sessionId)
	run.Heartbeat.fire(0.08)
	local obj = { ClassName = "Folder", GetFullName = function() return "Workspace.Transient" end }
	game.DescendantAdded.fire(obj)
	game.DescendantRemoving.fire(obj)
	scheduled[1]()
	check("the deadline detaches every listener", run.Heartbeat.idle() and game.DescendantAdded.idle() and game.DescendantRemoving.idle())
	check("automatic stop waits for collection", command("status", sessionId).data.state == "ready" and command("start", "next").code == "profile_busy")
	local captured = command("stop", sessionId).data
	check("cold interval excluded and mark aligned", #captured.frames == 2 and captured.frames[2][2] == 80 and captured.marks[1].frame == 1)
	check("churn outlives ephemeral instances without retaining them", captured.sections.added.total == 1 and captured.sections.removed.rows[1].name == "Folder")
	export.SessionStartTime, export.SessionEndTime = 0, 0
	local cancelled = command("start", "aborted", { isCancelled = function() return true end })
	check("interrupted initialization releases owned CPU sampler", cancelled.code == "cancelled" and stops == 1 and run.Heartbeat.idle())
	clock += 1
	local nextStatus = command("start", "next").data
	check("an unavailable MicroProfiler does not disable other collectors", not nextStatus.microprofiler and nextStatus.scripts)
	scheduled[2]() -- expiry of the startup recording
	check("an old expiry cannot remove a later recording", command("status", "next").data.state == "recording")
	tools.disconnect()
	check("disconnect releases profiling and a stale start cannot resume",
		stops == 2 and toggles == 8 and run.Heartbeat.idle() and command("stop", "next").code == "profile_expired")
	args = nil
	check("no active recording in a user-started test", command("start", "manual").code == "no_playtest")
end
