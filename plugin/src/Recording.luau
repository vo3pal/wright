--!strict
-- Undo recordings, joined so one Ctrl+Z in Studio takes back a whole run.
--
-- Studio cannot nest recordings, so every write still opens and closes its
-- own. What joins them is how each one ends: the first change of a run is
-- committed, and each later change of that run is appended to the step before
-- it (Enum.FinishRecordingOperation.Append).
--
-- A change is appended only while the newest step on Studio's undo stack is
-- known to be the same run's. Anything else that finishes a recording (the
-- user moving a part, another chat's run), an undo or a redo breaks the chain,
-- and the next change starts a new step. A command that does not come from a
-- run (the app's own revert) never joins one.

local ChangeHistoryService = game:GetService("ChangeHistoryService")

local Config = require(script.Parent.Config)

local Recording = {}

export type Outcome = { appended: boolean }

-- The run each command coroutine is working for.
local groups: { [thread]: string } = setmetatable({}, { __mode = "k" }) :: any
-- How this coroutine's recordings ended, for the command's result.
local outcomes: { [thread]: Outcome } = setmetatable({}, { __mode = "k" }) :: any
-- The run that owns the newest undo step, or nil when that is not known.
local lastGroup: string? = nil
-- Recordings opened here, so their own "finished" event is not taken for the user's.
local ours: { [string]: boolean } = {}
local ourNames: { [string]: boolean } = {}

local function operation(name: string): any
	local found, item = pcall(function()
		return (Enum :: any).FinishRecordingOperation[name]
	end)
	return if found then item else nil
end

local COMMIT, CANCEL, APPEND = operation("Commit"), operation("Cancel"), operation("Append")

local connections: { RBXScriptConnection } = {}

local function connect(event: string, handler: (...any) -> ())
	pcall(function()
		local conn = (ChangeHistoryService :: any)[event]:Connect(handler)
		if conn then
			table.insert(connections, conn)
		end
	end)
end

function Recording.unload()
	for _, conn in connections do
		pcall(function()
			conn:Disconnect()
		end)
	end
	table.clear(connections)
end

connect("OnRecordingFinished", function(name: any, _displayName: any, identifier: any)
	if type(identifier) == "string" then
		if ours[identifier] then
			ours[identifier] = nil
			return
		end
	elseif type(name) == "string" and ourNames[name] then
		return
	end
	lastGroup = nil
end)
connect("OnUndo", function()
	lastGroup = nil
end)
connect("OnRedo", function()
	lastGroup = nil
end)

-- The run a host operation belongs to. Tool calls are numbered
-- "<chat id>:<run id>:<tool call>"; the app's own commands ("ui:...") are not.
function Recording.groupOf(operationId: any): string?
	if type(operationId) ~= "string" then
		return nil
	end
	local chat, run = string.match(operationId, "^([%x%-]+):([%x%-]+):")
	if chat and run and #chat == 36 and #run == 36 then
		return run
	end
	return nil
end

-- Run `fn` as part of `group`. The previous value is put back afterwards, so a
-- command dispatched from inside another keeps the outer command's run.
function Recording.forRun<T...>(group: string?, fn: () -> T...): T...
	local thread = coroutine.running()
	local previous = groups[thread]
	groups[thread] = group :: any
	local results = table.pack(pcall(fn))
	groups[thread] = previous :: any
	if not results[1] then
		error(results[2], 0)
	end
	return table.unpack(results, 2, results.n)
end

-- Open a recording. Nil when Studio refuses (another is open).
function Recording.begin(name: string): string?
	local recording = ChangeHistoryService:TryBeginRecording(name)
	if recording then
		ours[recording] = true
		ourNames[name] = true
	end
	return recording
end

-- Close a recording: cancelled when the work failed, otherwise joined to the
-- run's previous step or committed as a new one.
function Recording.finish(recording: string, succeeded: boolean)
	if not succeeded then
		ChangeHistoryService:FinishRecording(recording, CANCEL)
		return
	end
	local thread = coroutine.running()
	local group = groups[thread]
	local append = Config.GROUP_RUN_UNDO and APPEND ~= nil and group ~= nil and lastGroup == group
	if append then
		append = pcall(function()
			ChangeHistoryService:FinishRecording(recording, APPEND)
		end)
	end
	if not append then
		ChangeHistoryService:FinishRecording(recording, COMMIT)
	end
	lastGroup = group
	local earlier = outcomes[thread]
	outcomes[thread] = { appended = append and (earlier == nil or earlier.appended) }
end

-- How the calling coroutine's recordings ended, once.
function Recording.takeOutcome(): Outcome?
	local thread = coroutine.running()
	local outcome = outcomes[thread]
	outcomes[thread] = nil :: any
	return outcome
end

return Recording
