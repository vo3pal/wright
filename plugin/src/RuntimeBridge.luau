--!nonstrict
-- Reaching inside a running playtest.
--
-- During a playtest Studio loads this plugin again in the play server and the
-- play client. The server owns the primary connection; the client's peer
-- socket only carries output and fixed profiling commands.
--   * Client work is relayed. The server plugin puts a RemoteFunction in
--     ReplicatedStorage; the client plugin answers it.
--   * Snippets run inside the game. Each side adds one small script to the
--     running game that `require`s a throwaway ModuleScript, so the snippet
--     sees the same module state the game's own scripts hold. Nothing is added
--     to the saved place: these scripts exist only in the running copy.

local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")
local ServerScriptService = game:GetService("ServerScriptService")

local RuntimeBridge = {}

local RELAY_NAME = "__WrightClientRelay"
local EVAL_SCRIPT_NAME = "__WrightSnippetRunner"
local EVAL_FUNCTION_NAME = "Run"
local RELAY_TIMEOUT = 20
local PLAYER_WAIT = 10
local START_WAIT = 15

-- What the server may ask the client plugin to do.
local CLIENT_COMMANDS: { [string]: boolean } = {
	capture_begin = true,
	runtime_eval = true,
	send_input = true,
	ui_snapshot = true,
	ui_click = true,
}

local function fail(message: string, code: string?)
	return { success = false, error = message, code = code }
end

function RuntimeBridge.isServer(): boolean
	return RunService:IsRunning() and not RunService:IsClient()
end

function RuntimeBridge.isClient(): boolean
	return RunService:IsRunning() and RunService:IsClient()
end

-- ── Client relay ───────────────────────────────────────────────────────────

-- Called once when the plugin loads. `dispatch` runs a command in this
-- DataModel and returns its { success, data, error } table.
function RuntimeBridge.start(dispatch: (command: string, params: any) -> any)
	task.spawn(function()
		-- A play DataModel may not report that it is running in its first
		-- moments. The edit DataModel never does, so stop looking after a while.
		local deadline = os.clock() + START_WAIT
		while not RunService:IsRunning() do
			if os.clock() > deadline then
				return
			end
			task.wait(0.2)
		end
		if not RunService:IsClient() then
			if not ReplicatedStorage:FindFirstChild(RELAY_NAME) then
				local remote = Instance.new("RemoteFunction")
				remote.Name = RELAY_NAME
				remote.Parent = ReplicatedStorage
			end
			return
		end
		local remote = ReplicatedStorage:WaitForChild(RELAY_NAME, 60)
		if not remote or not remote:IsA("RemoteFunction") then
			return
		end
		remote.OnClientInvoke = function(envelope: any)
			if type(envelope) ~= "table" or type(envelope.command) ~= "string" then
				return fail("Malformed relay request.")
			end
			if not CLIENT_COMMANDS[envelope.command] then
				return fail("The play client does not run " .. envelope.command .. ".")
			end
			local ran, result = pcall(dispatch, envelope.command, envelope.params or {})
			if not ran then
				return fail(tostring(result))
			end
			return result
		end
	end)
end

-- True for Studio's Run mode (F8), which simulates the server with no player.
local function serverOnly(): boolean
	local asked, runMode = pcall(function()
		return RunService:IsRunMode()
	end)
	if asked and runMode == true then
		return true
	end
	-- The mode Wright started the test in, from the test's args.
	local okArgs, args = pcall(function()
		return game:GetService("StudioTestService"):GetTestArgs()
	end)
	return okArgs and type(args) == "table" and type(args.wright) == "table" and args.wright.mode == "run"
end

local NO_CLIENT = 'This playtest has no player, so there is no client or screen to use. Run mode has none; stop it and start the playtest in "play" mode.'

local function firstPlayer(): Player?
	local deadline = os.clock() + PLAYER_WAIT
	repeat
		local player = Players:GetPlayers()[1]
		if player then
			return player
		end
		task.wait(0.1)
	until os.clock() > deadline
	return nil
end

-- Server only: run a command in the play client and wait for its answer.
function RuntimeBridge.invokeClient(command: string, params: any, timeout: number?)
	if not RuntimeBridge.isServer() then
		return fail("Only the play server can reach the play client.", "wrong_data_model")
	end
	if serverOnly() then
		return fail(NO_CLIENT, "no_client")
	end
	local remote = ReplicatedStorage:FindFirstChild(RELAY_NAME)
	if not remote or not remote:IsA("RemoteFunction") then
		return fail("The link to the play client is not ready. Try again in a moment, or stop the playtest and start it again.", "client_unavailable")
	end
	local player = firstPlayer()
	if not player then
		return fail(NO_CLIENT, "no_client")
	end
	local finished = false
	local outcome: any = nil
	task.spawn(function()
		local invoked, value = pcall(function()
			return remote:InvokeClient(player, { command = command, params = params })
		end)
		outcome = if invoked then value else fail("The play client did not answer: " .. tostring(value), "client_error")
		finished = true
	end)
	local deadline = os.clock() + (timeout or RELAY_TIMEOUT)
	while not finished and os.clock() < deadline do
		task.wait(0.03)
	end
	if not finished then
		return fail(
			"The play client did not answer in time. Make sure the Wright plugin is on and the playtest window is open, then try again.",
			"client_timeout"
		)
	end
	if type(outcome) ~= "table" then
		return fail("The play client sent back nothing usable.", "client_error")
	end
	return outcome
end

-- ── Snippets inside the game ───────────────────────────────────────────────

-- Runs as an ordinary Script (server) or LocalScript (client) in the playtest.
local EVAL_SOURCE = [[
-- Added by the Wright plugin for this playtest only; it is not saved with the
-- place. It runs snippets Wright sends so they see the game's live modules.
-- ValueText is the plugin's own formatter, copied in beside this script.
local formatted, ValueText = pcall(require, script:WaitForChild("ValueText", 5))

local function describe(value)
	return if formatted then ValueText.format(value) else tostring(value)
end

local run = Instance.new("BindableFunction")
run.Name = "Run"
run.OnInvoke = function(module)
	local output, chars, truncated = {}, 0, false
	local function capture(prefix)
		return function(...)
			local parts = table.pack(...)
			local pieces = table.create(parts.n)
			for index = 1, parts.n do
				pieces[index] = describe(parts[index])
			end
			local line = prefix .. table.concat(pieces, " ")
			if #output >= 200 or chars + #line > 12000 then
				truncated = true
				return
			end
			chars += #line
			table.insert(output, line)
		end
	end
	local loaded, snippet = pcall(require, module)
	if not loaded or type(snippet) ~= "function" then
		return { ok = false, error = "Could not load the snippet: " .. tostring(snippet), output = output, truncated = truncated }
	end
	local results = table.pack(pcall(snippet, capture(""), capture("[warn] ")))
	if not results[1] then
		return { ok = false, error = tostring(results[2]), output = output, truncated = truncated }
	end
	local returned = {}
	for index = 2, results.n do
		table.insert(returned, describe(results[index]))
	end
	return { ok = true, output = output, returned = returned, truncated = truncated }
end
run.Parent = script
]]

local function evalContainer(): Instance?
	if RunService:IsClient() then
		local player = Players.LocalPlayer
		return if player then player:WaitForChild("PlayerScripts", 10) else nil
	end
	return ServerScriptService
end

local function ensureRunner(): (BindableFunction?, string?)
	local container = evalContainer()
	if not container then
		return nil, "The player's scripts have not loaded yet. Try again in a moment."
	end
	local runner = container:FindFirstChild(EVAL_SCRIPT_NAME)
	if not runner then
		local created = Instance.new(if RunService:IsClient() then "LocalScript" else "Script")
		created.Name = EVAL_SCRIPT_NAME
		script.Parent.ValueText:Clone().Parent = created
		local sourced, sourceError = pcall(function()
			(created :: any).Source = EVAL_SOURCE
		end)
		if not sourced then
			created:Destroy()
			return nil, "Could not prepare the snippet runner: " .. tostring(sourceError)
		end
		created.Parent = container
		runner = created
	end
	local run = runner:WaitForChild(EVAL_FUNCTION_NAME, 5)
	if not run or not run:IsA("BindableFunction") then
		return nil, "The snippet runner did not start in this playtest."
	end
	return run, nil
end

-- Run a snippet inside this running DataModel (server or client).
function RuntimeBridge.eval(code: any)
	if type(code) ~= "string" or code == "" then
		return fail("Missing code.")
	end
	if not RunService:IsRunning() then
		return fail("No playtest is running. Start one, then run the snippet again.", "no_playtest")
	end
	local run, runnerError = ensureRunner()
	if not run then
		return fail(runnerError or "The snippet runner is unavailable.", "runtime_unavailable")
	end
	local module = Instance.new("ModuleScript")
	module.Name = "WrightSnippet"
	local sourced, sourceError = pcall(function()
		module.Source = "return function(print, warn)\n" .. code .. "\nend"
	end)
	if not sourced then
		module:Destroy()
		return fail("Could not prepare the snippet: " .. tostring(sourceError))
	end
	local invoked, outcome = pcall(function()
		return run:Invoke(module)
	end)
	module:Destroy()
	if not invoked or type(outcome) ~= "table" then
		return fail("The snippet runner failed: " .. tostring(outcome), "runtime_unavailable")
	end
	local data = { output = outcome.output or {}, returned = outcome.returned or {}, truncated = outcome.truncated == true }
	if not outcome.ok then
		return { success = false, error = "Luau error: " .. tostring(outcome.error), code = "luau_error", data = data }
	end
	return { success = true, data = data }
end

return RuntimeBridge
