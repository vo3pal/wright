--!strict
-- Script reading/writing through ScriptEditorService (never write Source
-- directly), each mutation wrapped in a ChangeHistoryService recording.

local ScriptEditorService = game:GetService("ScriptEditorService")
local Recording = require(script.Parent.Recording)

local ReadTools = require(script.Parent.ReadTools)
local BatchContext = require(script.Parent.BatchContext)

local ScriptTools = {}

-- Run a mutation inside a guarded recording. Returns ok, err.
-- When a batch owns the outer recording, run `fn` directly (recordings cannot
-- be nested in Roblox).
local function withRecording(name: string, fn: () -> ()): (boolean, string?)
	if BatchContext.isSuppressed() then
		local ok, err = (pcall :: any)(fn)
		if not ok then
			return false, tostring(err)
		end
		return true, nil
	end

	local recording = Recording.begin(name)
	if not recording then
		return false, "Could not begin an undo recording (another may be active)."
	end

	local ok, err = (pcall :: any)(fn)
	Recording.finish(recording, ok)

	if not ok then
		return false, tostring(err)
	end
	return true, nil
end

local SCRIPT_CLASSES = {
	Script = true,
	LocalScript = true,
	ModuleScript = true,
}

function ScriptTools.read(target: LuaSourceContainer): string
	return ReadTools.readSource(target)
end

function ScriptTools.write(target: LuaSourceContainer, newSource: string, expectedSource: string?): (boolean, string?)
	return withRecording("AI: Write " .. target.Name, function()
		local conflicted = false
		ScriptEditorService:UpdateSourceAsync(target, function(old)
			if expectedSource ~= nil and old ~= expectedSource then
				conflicted = true
				return nil
			end
			return newSource
		end)
		if conflicted then
			error("Script changed after preflight. Nothing was written; read the current source before retrying.")
		end
	end)
end

-- Create a new script under parent and set its source.
function ScriptTools.create(
	parent: Instance,
	name: string,
	scriptType: string,
	source: string
): (Instance?, string?)
	if not SCRIPT_CLASSES[scriptType] then
		return nil, "Invalid scriptType: " .. tostring(scriptType)
	end

	local created: Instance? = nil
	local ok, err = withRecording("AI: Create " .. scriptType, function()
		local inst = Instance.new(scriptType :: any) :: LuaSourceContainer
		inst.Name = name
		ScriptEditorService:UpdateSourceAsync(inst, function(_old)
			return source
		end)
		inst.Parent = parent
		created = inst
	end)

	if not ok then
		return nil, err
	end
	return created, nil
end

local function findClosestMatch(source: string, target: string): (string, number)
	if #target == 0 or #source == 0 then
		return "", 0
	end

	-- Build a frequency map of non-whitespace tokens in the target.
	local targetTokens: { [string]: number } = {}
	local targetTokenCount = 0
	for token in target:gmatch("%S+") do
		targetTokens[token] = (targetTokens[token] or 0) + 1
		targetTokenCount += 1
	end
	if targetTokenCount == 0 then
		return "", 0
	end

	-- Slide a window of targetLen bytes across source, scoring by token overlap.
	-- Step by half the target length so we don't miss a good match at boundaries.
	local targetLen = #target
	local step = math.max(1, math.floor(targetLen / 2))
	local bestScore = 0
	local bestStart = 1

	for i = 1, #source, step do
		local windowEnd = math.min(i + targetLen + 20 - 1, #source)
		local window = string.sub(source, i, windowEnd)

		-- Count how many target tokens appear in this window (capped at target freq).
		local windowTokens: { [string]: number } = {}
		for token in window:gmatch("%S+") do
			windowTokens[token] = (windowTokens[token] or 0) + 1
		end

		local overlap = 0
		for token, targetFreq in pairs(targetTokens) do
			local windowFreq = windowTokens[token] or 0
			overlap += math.min(targetFreq, windowFreq)
		end

		local score = overlap / targetTokenCount
		if score > bestScore then
			bestScore = score
			bestStart = i
		end
	end

	local bestMatch = string.sub(source, bestStart, math.min(bestStart + targetLen + 20 - 1, #source))
	return bestMatch, bestScore
end

-- Apply a single {old,new} patch to `source`. Returns the updated string on
-- success, or nil + error message on failure.
local function applyOnePatch(source: string, old: string, new: string): (string?, string?)
	-- Reject empty `old` — string.find("", ...) always matches at pos 1 which
	-- would silently prepend `new` to the entire file.
	if #old == 0 then
		return nil, nil
	end

	-- Exact match only. A whitespace-tolerant match can target a different span
	-- of code from the one the agent inspected.
	local s, e = string.find(source, old, 1, true)
	if s and e then
		if string.find(source, old, s + 1, true) then return nil, "Patch text matches multiple locations; include more unique context." end
		return string.sub(source, 1, s - 1) .. new .. string.sub(source, e + 1), nil
	end

	return nil, nil
end

function ScriptTools.patch(
	target: LuaSourceContainer,
	patches: { { old: string, new: string } },
	expectedSource: string?
): (boolean, string?)
	local simulated = ReadTools.readSource(target)
	if expectedSource ~= nil and simulated ~= expectedSource then
		return false, "Script changed after preflight. Nothing was written; read the current source before retrying."
	end
	local appliedIndices: { number } = {}

	for i, patch in ipairs(patches) do
		local result, patchError = applyOnePatch(simulated, patch.old, patch.new)
		if patchError then return false, patchError .. " No patches were committed." end

		if result then
			simulated = result
			table.insert(appliedIndices, i)
		else
			-- The dry run is atomic: nothing has touched Studio yet. Do not tell the
			-- caller that earlier patches were applied, because that would invite it
			-- to resend only the failed patch and lose the intended full change set.
			local closest, score = findClosestMatch(simulated, patch.old)

			local validatedStr = #appliedIndices > 0
				and ("Patches " .. table.concat(appliedIndices, ",") .. " validated in the dry run. ")
				or "No patches validated before the failure. "

			local errMsg = string.format(
				"%sPatch %d/%d failed: target text not found. No patches were committed.\n" ..
				"Read the current source and resubmit the complete corrected patch list.\n\n" ..
				"Expected to find:\n```\n%s\n```\n",
				validatedStr, i, #patches,
				string.sub(patch.old, 1, 400)
			)

			if score > 0.3 and #closest > 0 then
				errMsg = errMsg .. string.format(
					"\nClosest match found (%.0f%% similar):\n```\n%s\n```\n",
					score * 100,
					string.sub(closest, 1, 400)
				)
			end

			errMsg = errMsg .. "\nTip: Use read_script to get the exact current source, then copy the exact text for 'old'."
			return false, errMsg
		end
	end

	-- Dry-run passed. Re-apply on the authoritative live source inside the
	-- callback so any edits made between our read and this write are not lost.
	-- A race is a conflict, never a best-effort partial write: throwing makes
	-- withRecording cancel the recording and leaves the script unchanged.
	return withRecording("AI: Patch " .. target.Name, function()
		ScriptEditorService:UpdateSourceAsync(target, function(current)
			if expectedSource ~= nil and current ~= expectedSource then
				error("Script changed after preflight. Nothing was written; read the current source before retrying.", 0)
			end
			local working = current
			for i, patch in ipairs(patches) do
				local result, _ = applyOnePatch(working, patch.old, patch.new)
				if not result then
					error(string.format(
						"Patch conflict at %d/%d: the script changed after validation. Nothing was committed; read the current source and resubmit the complete patch list.",
						i,
						#patches
					), 0)
				end
				working = result
			end
			return working
		end)
	end)
end

return ScriptTools
