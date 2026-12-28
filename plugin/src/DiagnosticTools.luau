--!strict
-- Static analysis and diagnostic scanning of every script in the DataModel.
--
-- Provides workspace-wide compile-check (via loadstring, which in the plugin
-- context uses the real Luau compiler) plus heuristic pattern-based checks for
-- deprecated APIs, common AI-generated mistakes, and runtime-risk patterns.

local ReadTools = require(script.Parent.ReadTools)
local PathResolver = require(script.Parent.PathResolver)
local ScriptIndex = require(script.Parent.ScriptIndex)

local DiagnosticTools = {}

-- ── Blacklisted services (locked / internal) ────────────────────────────────
local SERVICE_BLACKLIST: { [string]: boolean } = {
	CoreGui = true,
	CorePackages = true,
	RobloxPluginGuiService = true,
	PluginGuiService = true,
}

-- ── Script class check ──────────────────────────────────────────────────────
local SCRIPT_CLASSES: { [string]: boolean } = {
	Script = true,
	LocalScript = true,
	ModuleScript = true,
}

-- ── Deprecated API patterns ─────────────────────────────────────────────────
-- Each entry: { pattern, not-pattern (false positive guard), kind, message }
type HeuristicRule = {
	pattern: string,
	guard: string?,        -- if this also matches, skip the hit (avoids false positives)
	kind: string,
	message: string,
	scriptTypes: { string }?,  -- nil = all types, or list of ClassName to restrict to
}

local HEURISTIC_RULES: { HeuristicRule } = {
	-- Deprecated globals
	{
		pattern = "%f[%w]wait%f[%W]%s*%(", -- plain wait()
		guard = "task%.wait",
		kind = "Deprecation",
		message = "Deprecated wait() — use task.wait() instead.",
	},
	{
		pattern = "%f[%w]spawn%f[%W]%s*%(", -- plain spawn()
		guard = "task%.spawn",
		kind = "Deprecation",
		message = "Deprecated spawn() — use task.spawn() instead.",
	},
	{
		pattern = "%f[%w]delay%f[%W]%s*%(", -- plain delay()
		guard = "task%.delay",
		kind = "Deprecation",
		message = "Deprecated delay() — use task.delay() instead.",
	},

	-- Runtime risks: LocalPlayer in a server Script
	{
		pattern = "game%.Players%.LocalPlayer",
		kind = "RuntimeRisk",
		message = "game.Players.LocalPlayer in a Server Script will return nil at runtime.",
		scriptTypes = { "Script" },
	},
	{
		pattern = "Players%.LocalPlayer",
		guard = "game%.Players%.LocalPlayer",
		kind = "RuntimeRisk",
		message = "Players.LocalPlayer in a Server Script will return nil at runtime.",
		scriptTypes = { "Script" },
	},

	-- DataStore without pcall
	-- NOTE: guard is matched against the full source, not just the line,
	-- because the pcall wrapper is typically on a different line.
	{
		pattern = ":GetAsync%(",
		kind = "Warning",
		message = "DataStore :GetAsync() can fail — wrap in pcall for reliability.",
	},
	{
		pattern = ":SetAsync%(",
		kind = "Warning",
		message = "DataStore :SetAsync() can fail — wrap in pcall for reliability.",
	},
	{
		pattern = ":UpdateAsync%(",
		kind = "Warning",
		message = "DataStore :UpdateAsync() can fail — wrap in pcall for reliability.",
	},

	-- Connect without Disconnect (potential memory leak)
	{
		pattern = "%.Changed:Connect%(",
		kind = "Info",
		message = "Event connection — ensure it is disconnected when no longer needed to prevent memory leaks.",
	},
}

-- ── Per-line heuristic scan ─────────────────────────────────────────────────
local DATASTORE_WINDOW = 5 -- lines either side of a DataStore call to check for pcall

local function scanHeuristics(
	source: string,
	className: string,
	maxIssues: number,
	context: any?,
	includeDeprecations: boolean?,
	includeSuggestions: boolean?
): { { kind: string, line: number, message: string } }
	local issues: { { kind: string, line: number, message: string } } = {}

	-- Pre-split into lines once so DataStore window checks don't re-split per hit.
	local sourceLines: { string } = string.split(source, "\n")
	local totalLines = #sourceLines
	local terrainLine: number? = nil
	local hasLoop = false
	local hasYield = false

	for lineNum, line in ipairs(sourceLines) do
		if lineNum % 200 == 0 then if context and context.isCancelled() then error("Diagnostics cancelled.") end; task.wait() end
		-- Skip comment lines
		if line:match("^%s*%-%-") then
			continue
		end
		local codeLine = string.gsub(line, "%-%-.*$", "")
		if not terrainLine and (
			codeLine:find(":WriteVoxels%s*%(")
			or codeLine:find(":WriteVoxelChannels%s*%(")
			or codeLine:find(":ReadVoxels%s*%(")
			or codeLine:find(":ReadVoxelChannels%s*%(")
			or codeLine:find(":PasteRegion%s*%(")
			or codeLine:find(":FillRegion%s*%(")
			or codeLine:find(":FillBlock%s*%(")
			or codeLine:find(":FillBall%s*%(")
			or codeLine:find(":FillCylinder%s*%(")
			or codeLine:find(":FillWedge%s*%(")
		) then
			terrainLine = lineNum
		end
		if not hasLoop and (
			codeLine:find("%f[%w]for%f[%W]")
			or codeLine:find("%f[%w]while%f[%W]")
			or codeLine:find("%f[%w]repeat%f[%W]")
		) then
			hasLoop = true
		end
		if not hasYield and (
			codeLine:find("task%.wait%s*%(")
			or codeLine:find("%f[%w]wait%s*%(")
			or codeLine:find(":Wait%s*%(")
			or codeLine:find("coroutine%.yield%s*%(")
		) then
			hasYield = true
		end

		for _, rule in ipairs(HEURISTIC_RULES) do
			if rule.kind == "Deprecation" and includeDeprecations == false then continue end
			if rule.kind == "Info" and includeSuggestions ~= true then continue end
			-- Restrict to certain script types?
			if rule.scriptTypes then
				local matches = false
				for _, st in ipairs(rule.scriptTypes) do
					if st == className then
						matches = true
						break
					end
				end
				if not matches then
					continue
				end
			end

			if line:match(rule.pattern) then
				-- Apply false-positive guard.
				if rule.guard then
					if line:match(rule.guard) then
						continue
					end
				elseif rule.kind == "Warning" and string.find(rule.message, "DataStore", 1, true) then
					-- Check a ±DATASTORE_WINDOW line window around this line for pcall.
					-- This avoids the false negative (whole-file pcall) and the false
					-- positive (same-line only) — pcall wrappers are always nearby.
					local windowStart = math.max(1, lineNum - DATASTORE_WINDOW)
					local windowEnd = math.min(totalLines, lineNum + DATASTORE_WINDOW)
					local windowHasPcall = false
					for w = windowStart, windowEnd do
						if sourceLines[w]:find("%f[%w]pcall%f[%W]") then
							windowHasPcall = true
							break
						end
					end
					if windowHasPcall then
						continue
					end
				end

				table.insert(issues, {
					kind = rule.kind,
					line = lineNum,
					message = rule.message,
				})

				if #issues >= maxIssues then
					return issues
				end
			end
		end
	end

	if terrainLine and hasLoop and not hasYield and #issues < maxIssues then
		table.insert(issues, {
			kind = "Warning",
			line = terrainLine,
			message = "Terrain voxel operations inside loops without task.wait() can freeze Studio or trigger 'plugin is not responding' when run in edit mode — yield periodically (e.g. task.wait() per chunk or every ~16 ms).",
		})
	end

	return issues
end

-- ── Compile check a single script via loadstring ────────────────────────────
local function compileCheck(
	source: string,
	scriptPath: string
): { kind: string, line: number, message: string }?
	local fn, compileErr = loadstring(source, "=" .. scriptPath)
	if not fn and compileErr then
		local lineMatch = compileErr:match(":(%d+):")
		local lineNum = tonumber(lineMatch) or 0
		-- Strip the path prefix from the error message for readability
		local cleanMsg = compileErr:match(":%d+: (.+)") or compileErr
		return {
			kind = "SyntaxError",
			line = lineNum,
			message = cleanMsg,
		}
	end
	return nil
end


export type ScriptDiagnostic = {
  complete: boolean?, truncated: boolean?, analysis: string?,
	scriptPath: string,
	className: string,
	issues: { { kind: string, line: number, message: string } },
}

export type ScanResult = {
  complete: boolean?, truncated: boolean?, analysis: string?,
	checked: number,
	withIssues: number,
	totalIssues: number,
	results: { ScriptDiagnostic },
}

-- ── Main workspace scan ─────────────────────────────────────────────────────
-- pathFilter: optional dot-path root (e.g. "ServerScriptService") to scope the scan
-- includeDeprecations: whether to include deprecation warnings (default true)
-- includeSuggestions: whether to include style suggestions (default false)
function DiagnosticTools.scanAll(
	pathFilter: string?,
	includeDeprecations: boolean?,
	includeSuggestions: boolean?,
	maxResults: number?,
	context: any?
): ScanResult
	local shouldCheckDeprecations = if includeDeprecations == nil then true else includeDeprecations
	local shouldCheckSuggestions = if includeSuggestions == nil then false else includeSuggestions
	local maxIssuesPerScript = 50
	local maxScripts = maxResults or 50

	local checked = 0
  local issueCapReached = false
	local allResults: { ScriptDiagnostic } = {}

	-- Build the list of root containers to scan
	local roots: { Instance } = {}
	if pathFilter and pathFilter ~= "" then
		local current = PathResolver.resolve(pathFilter)
		if not current then error("Diagnostic scope not found: " .. pathFilter) end
		table.insert(roots, current)
	else
		for _, child in ipairs(game:GetChildren()) do
			if not SERVICE_BLACKLIST[child.Name] then
				table.insert(roots, child)
			end
		end
	end

	-- Scan each root
	for _, root in ipairs(roots) do
		local descendants = ScriptIndex.list(root, context)

		for _, inst in ipairs(descendants) do
			checked += 1
			if checked % 10 == 0 then
				if context and context.isCancelled() then error("Diagnostic scan cancelled.") end
				if context then context.progress(checked, nil, "Checking scripts") end
				task.wait()
			end

			-- Read source (prefer live editor buffer)
			local source = ScriptIndex.source(inst)
			if not source or #source == 0 then
				continue
			end

			local scriptPath = PathResolver.toPath(inst)
			local issues: { { kind: string, line: number, message: string } } = {}

			-- 1. Compile check (syntax errors — always run)
			local syntaxErr = compileCheck(source, scriptPath)
			if syntaxErr then
				table.insert(issues, syntaxErr)
				-- If there's a syntax error, skip other checks — they won't be meaningful
				table.insert(allResults, {
					scriptPath = scriptPath,
					className = inst.ClassName,
					issues = issues,
				})
				if #allResults >= maxScripts then break end
				continue
			end

			-- 2. Heuristic pattern checks
			local heuristics = scanHeuristics(source, inst.ClassName, maxIssuesPerScript, context, shouldCheckDeprecations, shouldCheckSuggestions)
      if #heuristics >= maxIssuesPerScript then issueCapReached = true end
			for _, h in ipairs(heuristics) do
				if h.kind == "Deprecation" and not shouldCheckDeprecations then
					continue
				end
				if h.kind == "Info" and not shouldCheckSuggestions then
					continue
				end
				table.insert(issues, h)
			end

			if #issues > 0 then
				table.insert(allResults, {
					scriptPath = scriptPath,
					className = inst.ClassName,
					issues = issues,
				})
				if #allResults >= maxScripts then break end
			end
		end
		-- Bug 3 fix: break outer loop immediately once cap is reached
		if #allResults >= maxScripts then
			break
		end
	end

	-- Count totals
	local totalIssues = 0
	for _, r in ipairs(allResults) do
		totalIssues += #r.issues
	end

	return {
		checked = checked,
		withIssues = #allResults,
		totalIssues = totalIssues,
		results = allResults,
		truncated = #allResults >= maxScripts or issueCapReached,
		complete = #allResults < maxScripts and not issueCapReached,
		analysis = "syntax and heuristic checks; not a Luau typecheck or runtime test",
	}
end

-- ── Scan a single script by instance ────────────────────────────────────────
function DiagnosticTools.scanOne(
	target: LuaSourceContainer,
	includeDeprecations: boolean?,
	includeSuggestions: boolean?,
	context: any?
): ScriptDiagnostic
	local shouldCheckDeprecations = if includeDeprecations == nil then true else includeDeprecations
	local shouldCheckSuggestions = if includeSuggestions == nil then false else includeSuggestions
	local source = ReadTools.readSource(target)
	local scriptPath = PathResolver.toPath(target)
	local issues: { { kind: string, line: number, message: string } } = {}

	if not source or #source == 0 then
		return {
			scriptPath = scriptPath,
			className = target.ClassName,
			issues = {},
		}
	end

	-- Compile check
	local syntaxErr = compileCheck(source, scriptPath)
	if syntaxErr then
		table.insert(issues, syntaxErr)
		return {
			scriptPath = scriptPath,
			className = target.ClassName,
			issues = issues,
		}
	end

	-- Heuristic scan
	local heuristics = scanHeuristics(source, target.ClassName, 50, context, shouldCheckDeprecations, shouldCheckSuggestions)
	for _, h in ipairs(heuristics) do
		if h.kind == "Deprecation" and not shouldCheckDeprecations then
			continue
		end
		if h.kind == "Info" and not shouldCheckSuggestions then
			continue
		end
		table.insert(issues, h)
	end

	return {
		scriptPath = scriptPath,
		className = target.ClassName,
		issues = issues,
    complete = #heuristics < 50, truncated = #heuristics >= 50,
    analysis = "syntax and heuristic checks; not a Luau typecheck or runtime test",
	}
end

return DiagnosticTools
