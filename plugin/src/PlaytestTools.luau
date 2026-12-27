--!strict
-- Playtests, on both sides of Studio's edit -> play handoff.
--
--   * Edit window: PlaytestLauncher starts the test with StudioTestService and
--     passes the session id and place identity in the test's args.
--   * Play server and play client: Studio loads this plugin again in each. Each
--     records only its own output (a DataModel's LogService hears nothing from
--     the others) and sends it to Wright over its own connection.
--   * Stop: the play server calls StudioTestService:EndTest, the only place
--     that may. The edit window's Execute*ModeAsync then returns, which is how
--     Wright knows for certain the test ended.
-- Nothing is added to the place or to the running game for any of this.
--
-- "play" = F5 solo (server + client). "run" = F8 server-only.

local RunService = game:GetService("RunService")
local HttpService = game:GetService("HttpService")
local LogService = game:GetService("LogService")
local StudioTestService = game:GetService("StudioTestService")

local PlaytestCapture = require(script.Parent.PlaytestCapture)
local PlaytestLauncher = require(script.Parent.PlaytestLauncher)

local PlaytestTools = {}

type ErrorEntry = {
	timestamp: number,
	message: string,
	trace: string,
	scriptPath: string,
	line: number,
	count: number,
}

type Runtime = {
	capture: PlaytestCapture.Capture,
	sessionId: string,
	mode: string,
	startClock: number,
	adopted: boolean,
}

local runtime: Runtime? = nil

-- ── Identity and mode ───────────────────────────────────────────────────────

-- The `wright` table the edit window passed to Execute*ModeAsync, inside a
-- running test it started; nil in the edit window and in a test started with
-- Studio's own Play button.
function PlaytestTools.testArgs(): { sessionId: string, projectId: string?, mode: string?, startedAt: number?, profile: string? }?
	if not RunService:IsRunning() then return nil end
	local ok, args = pcall(function()
		return StudioTestService:GetTestArgs()
	end)
	if ok and type(args) == "table" and type(args.wright) == "table" and type(args.wright.sessionId) == "string" then
		return args.wright
	end
	return nil
end

-- "edit", "server" or "client": which of Studio's DataModels this plugin copy runs in.
function PlaytestTools.role(): string
	if not RunService:IsRunning() then return "edit" end
	return if RunService:IsClient() then "client" else "server"
end

function PlaytestTools.getStudioMode(): string
	if not RunService:IsRunning() then return "edit" end
	if RunService:IsClient() then return "play" end
	local asked, runMode = pcall(function()
		return RunService:IsRunMode()
	end)
	if asked then return if runMode then "run" else "play" end
	local args = PlaytestTools.testArgs()
	return if args and args.mode == "play" then "play" else "run"
end

-- ── Output inside a running test ────────────────────────────────────────────

local function messageTypeName(value: any): string
	local name = if typeof(value) == "EnumItem" then value.Name else tostring(value or "MessageOutput")
	return string.match(name, "Message%a+$") or name
end

-- Start recording this running DataModel's output. Safe to call repeatedly.
function PlaytestTools.ensureRuntime(): boolean
	if runtime then return true end
	if not RunService:IsRunning() then return false end
	local args = PlaytestTools.testArgs()
	local sessionId = if args then args.sessionId else HttpService:GenerateGUID(false)
	local source = if RunService:IsClient() then "client" else "server"
	local state: Runtime = {
		capture = PlaytestCapture.new(sessionId, source),
		sessionId = sessionId,
		mode = PlaytestTools.getStudioMode(),
		startClock = os.clock(),
		adopted = args == nil,
	}
	runtime = state
	-- Lines printed before this plugin copy loaded. Only lines from this test:
	-- the args say when it started.
	local startedAt = if args and type(args.startedAt) == "number" then args.startedAt else nil
	local okHistory, history = pcall(function()
		return LogService:GetLogHistory()
	end)
	if okHistory and type(history) == "table" then
		for index = math.max(1, #history - 499), #history do
			local entry = history[index]
			if type(entry) == "table" then
				local message = entry.message or entry.Message
				local stamp = entry.timestamp or entry.Timestamp
				local fresh = not startedAt or type(stamp) ~= "number" or stamp >= startedAt - 1
				if message ~= nil and fresh then
					state.capture:add(tostring(message), messageTypeName(entry.messageType or entry.MessageType), 0)
				end
			end
		end
	end
	LogService.MessageOut:Connect(function(message: string, messageType: Enum.MessageType)
		state.capture:add(message, messageType.Name, os.clock() - state.startClock)
	end)
	return true
end

-- Kept for WSClient's hello: true inside a running test.
function PlaytestTools.ensureLiveSession(): boolean
	return PlaytestTools.ensureRuntime()
end

function PlaytestTools.getSessionId(): string?
	return if runtime then (runtime :: Runtime).sessionId else nil
end

function PlaytestTools.flush()
	-- A play DataModel may not report that it is running in its first moments,
	-- so the push loop also starts recording once it does.
	if not runtime then PlaytestTools.ensureRuntime() end
	local state = runtime
	if state then
		state.capture:flush(os.clock() - state.startClock)
	end
end

function PlaytestTools.getLatestRevision(): number
	return if runtime then (runtime :: Runtime).capture:latestRevision() else 0
end

function PlaytestTools.getEntriesAfter(revision: number): { PlaytestCapture.Entry }
	return if runtime then (runtime :: Runtime).capture:entriesAfter(revision) else {}
end

-- ── Edit window ─────────────────────────────────────────────────────────────

-- What the edit window knows about the test it launched, for its hello and
-- its playtest_state messages. Nil outside the edit window.
function PlaytestTools.launcherState(): { [string]: any }?
	if RunService:IsRunning() then return nil end
	local state: { [string]: any } = PlaytestLauncher.state() or {}
	state.studioTestRunning = PlaytestLauncher.studioTestRunning()
	return state
end

function PlaytestTools.onLauncherChange(listener: () -> ())
	PlaytestLauncher.onChange(function()
		listener()
	end)
end

-- ── Commands ────────────────────────────────────────────────────────────────

local function errorsFrom(entries: { PlaytestCapture.Entry }): { ErrorEntry }
	local errors: { ErrorEntry } = {}
	for _, entry in entries do
		if entry.messageType == "MessageError" then
			-- Roblox error messages look like "Path.Script:42: message".
			local path, line = string.match(entry.message, "^([%w_%.%s]+):(%d+):")
			table.insert(errors, {
				timestamp = entry.timestamp,
				message = entry.message,
				trace = entry.trace or "",
				scriptPath = path or "[runtime]",
				line = tonumber(line) or 0,
				count = entry.count,
			})
		end
	end
	return errors
end

local function summary(state: Runtime): { [string]: any }
	state.capture:flush(nil)
	local counts = state.capture:counts()
	return {
		sessionId = state.sessionId,
		duration = os.clock() - state.startClock,
		mode = state.mode,
		errorCount = counts.errors,
		warningCount = counts.warnings,
		distinctErrors = counts.distinctErrors,
		distinctWarnings = counts.distinctWarnings,
		logCount = counts.entries,
		logs = state.capture.entries,
		errors = errorsFrom(state.capture.entries),
		adopted = state.adopted,
		source = state.capture.source,
	}
end

function PlaytestTools.startSession(mode: string?, requestedSessionId: string?, projectId: string?, profile: string?): {
	success: boolean,
	mode: string?,
	sessionId: string?,
	ready: boolean?,
	error: string?,
}
	local sessionMode = mode or "run"
	if sessionMode ~= "play" and sessionMode ~= "run" then
		return { success = false, error = 'mode must be "play" or "run".' }
	end
	if type(projectId) ~= "string" or projectId == "" then
		return { success = false, error = "Missing verified project identity for playtest handoff." }
	end
	local sessionId = if requestedSessionId and requestedSessionId ~= ""
		then requestedSessionId
		else HttpService:GenerateGUID(false)
	local started, problem = PlaytestLauncher.start(sessionMode, sessionId, projectId, profile)
	if not started then
		return { success = false, error = problem }
	end
	-- The play server's verified hello is the readiness acknowledgement.
	return { success = true, mode = sessionMode, sessionId = sessionId, ready = false }
end

-- On the play server: reply with the summary, then end the test. EndTest
-- destroys this DataModel, so it runs after the reply has gone. In the edit
-- window: the test it launched has not connected yet, or none is running.
function PlaytestTools.stopSession(expectedSessionId: string?): {
	success: boolean,
	data: { [string]: any }?,
	error: string?,
	code: string?,
}
	if PlaytestTools.role() == "client" then
		return { success = false, error = "Only the play server can end a playtest." }
	end
	if RunService:IsRunning() then
		PlaytestTools.ensureRuntime()
		local state = runtime :: Runtime
		if expectedSessionId and expectedSessionId ~= "" and not state.adopted and state.sessionId ~= expectedSessionId then
			return { success = false, error = "Playtest session identity changed; refusing to stop a different session." }
		end
		local data = summary(state)
		data.active = true
		data.stopping = true
		local endValue = PlaytestLauncher.endValue(state.sessionId)
		-- A moment for the play client to send its last lines first.
		task.delay(if state.mode == "play" then 0.6 else 0.1, function()
			pcall(function()
				StudioTestService:EndTest(endValue)
			end)
		end)
		return { success = true, data = data }
	end

	local launched = PlaytestLauncher.state()
	if PlaytestLauncher.running() or PlaytestLauncher.studioTestRunning() then
		return {
			success = false,
			code = "playtest_loading",
			error = "The playtest has not finished loading, and only its server can end it. Wright stops it as soon as the server connects.",
		}
	end
	local sessionId = if expectedSessionId and expectedSessionId ~= "" then expectedSessionId elseif launched then launched.sessionId else nil
	if not sessionId then
		return { success = false, error = "No active playtest session to stop." }
	end
	-- The edit window owns the link again: the test has ended.
	return {
		success = true,
		data = {
			sessionId = sessionId,
			duration = 0,
			mode = "edit",
			errorCount = 0,
			warningCount = 0,
			logCount = 0,
			errors = {},
			adopted = false,
			active = false,
			alreadyStopped = true,
			endedBy = if launched and launched.sessionId == sessionId then launched.endedBy else nil,
		},
	}
end

-- Returns the output recorded so far without stopping the test. `since`
-- (seconds since the test started) keeps entries seen again after it.
function PlaytestTools.getOutput(since: number?, filter: string?, waitFor: number?, limit: number?, context: any?): { [string]: any }
	if waitFor and waitFor > 0 then
		local deadline = os.clock() + math.min(waitFor, 25)
		while os.clock() < deadline do
			if context and context.isCancelled() then break end
			task.wait(math.min(0.1, deadline - os.clock()))
		end
	end

	if not RunService:IsRunning() then
		local launched = PlaytestLauncher.state()
		local running = PlaytestLauncher.running() or PlaytestLauncher.studioTestRunning()
		return {
			sessionId = if launched then launched.sessionId else nil,
			errors = {},
			logs = {},
			active = running,
			loading = running,
			duration = 0,
			mode = "edit",
			adopted = false,
			endedBy = if launched and not running then launched.endedBy else nil,
		}
	end

	PlaytestTools.ensureRuntime()
	local state = runtime :: Runtime
	state.capture:flush(os.clock() - state.startClock)
	local sinceTs = since or 0
	local maxLogs = if limit then math.max(1, math.floor(limit)) else 200
	local filtered: { PlaytestCapture.Entry } = {}
	for _, entry in state.capture.entries do
		local kind = entry.messageType
		local wanted = if filter == "error" then kind == "MessageError"
			elseif filter == "warn" then kind == "MessageWarning"
			elseif filter == "error+warn" then kind == "MessageError" or kind == "MessageWarning"
			else true
		if wanted and entry.lastTimestamp >= sinceTs then
			table.insert(filtered, entry)
		end
	end
	if #filtered > maxLogs then
		filtered = table.move(filtered, #filtered - maxLogs + 1, #filtered, 1, {})
	end
	local counts = state.capture:counts()
	return {
		sessionId = state.sessionId,
		errors = errorsFrom(filtered),
		logs = filtered,
		active = true,
		duration = os.clock() - state.startClock,
		mode = state.mode,
		adopted = state.adopted,
		errorCount = counts.errors,
		warningCount = counts.warnings,
		distinctErrors = counts.distinctErrors,
		source = state.capture.source,
	}
end

return PlaytestTools
