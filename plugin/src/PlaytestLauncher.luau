--!strict
-- Starts a playtest from the edit window with Studio's own test API and knows,
-- for certain, when it ends.
--
-- StudioTestService:Execute{Play,Run}ModeAsync(args) yields in the edit window
-- for the whole test and returns the value the play server gave EndTest. The
-- args reach the play server and the play client through GetTestArgs(), which
-- is how they learn the session id and the place's identity. Nothing is added
-- to the place. (Checked in Studio on 2026-12-14 with `npm run
-- live-playtest-probe`: GetTestArgs works on server and client, EndTest works
-- from the play server only, EditModeActive is false during any test.)

local RunService = game:GetService("RunService")
local StudioTestService = game:GetService("StudioTestService")

local PlaytestLauncher = {}

export type State = {
	sessionId: string,
	mode: string,
	state: string, -- "running" | "ended"
	startedAt: number, -- os.time()
	endedAt: number?,
	-- "wright" when the test ended through Wright's EndTest, "studio" otherwise
	-- (Studio's Stop button, or the game ended it).
	endedBy: string?,
	error: string?,
}

local current: State? = nil
local listeners: { (State) -> () } = {}

local function notify(state: State)
	for _, listener in listeners do
		task.spawn(listener, state)
	end
end

function PlaytestLauncher.onChange(listener: (State) -> ())
	table.insert(listeners, listener)
end

-- A copy of the latest test this window launched, or nil.
function PlaytestLauncher.state(): State?
	return if current then table.clone(current) else nil
end

-- True while Studio runs any test, including one started with Studio's Play button.
function PlaytestLauncher.studioTestRunning(): boolean
	local ok, editModeActive = pcall(function()
		return StudioTestService.EditModeActive
	end)
	return ok and editModeActive == false
end

function PlaytestLauncher.running(): boolean
	return current ~= nil and (current :: State).state == "running"
end

-- What the play server passes to EndTest, so the edit window can tell a stop
-- by Wright from any other end.
function PlaytestLauncher.endValue(sessionId: string): any
	return { wright = sessionId }
end

function PlaytestLauncher.start(mode: string, sessionId: string, projectId: string, profile: string?): (boolean, string?)
	if RunService:IsRunning() then
		return false, "Studio is already running a play/run session."
	end
	if PlaytestLauncher.running() or PlaytestLauncher.studioTestRunning() then
		return false, "A playtest is already running in Studio. Stop it first."
	end
	local state: State = {
		sessionId = sessionId,
		mode = mode,
		state = "running",
		startedAt = os.time(),
	}
	current = state
	local args = { wright = { sessionId = sessionId, projectId = projectId, mode = mode, startedAt = state.startedAt, profile = profile } }
	task.spawn(function()
		local ok, value = pcall(function()
			if mode == "play" then
				return StudioTestService:ExecutePlayModeAsync(args)
			end
			return StudioTestService:ExecuteRunModeAsync(args)
		end)
		state.state = "ended"
		state.endedAt = os.time()
		if not ok then
			state.error = tostring(value)
		end
		state.endedBy = if ok and type(value) == "table" and value.wright == sessionId then "wright" else "studio"
		notify(table.clone(state))
	end)

	-- Studio refuses a launch it cannot make (for example when the user already
	-- pressed Play): Execute*ModeAsync errors or returns at once instead of
	-- yielding for the length of the test.
	local deadline = os.clock() + 0.5
	while state.state == "running" and os.clock() < deadline do
		task.wait(0.05)
	end
	if state.state ~= "running" then
		local reason = if state.error then ": " .. state.error else " (it ended immediately)"
		return false, "Studio did not start the playtest" .. reason .. ". If a playtest is already running in Studio, stop it first."
	end
	notify(table.clone(state))
	return true, nil
end

return PlaytestLauncher
