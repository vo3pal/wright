--!strict
local Recording = require(script.Parent.Recording)
local HttpService = game:GetService("HttpService")
local BatchContext = require(script.Parent.BatchContext)
local RevertStore = require(script.Parent.RevertStore)

local CommandRouter -- forward declaration, set in init

local BatchTools = {}

local JSON_TABLE_PARAMS: { [string]: { [string]: boolean } } = {
	patch_script    = { patches = true },
	create_instance = { properties = true },
	create_ui_tree  = { tree = true },
}

local function decodeJsonParams(tool: string, params: any): (any, string?)
	local schema = JSON_TABLE_PARAMS[tool]
	if not schema then return params, nil end
	local decoded = {}
	for k, v in pairs(params) do
		if schema[k] and typeof(v) == "string" then
			local ok, parsed = pcall(function() return HttpService:JSONDecode(v) end)
			if not ok then
				return nil, string.format(
					"Parameter '%s' for tool '%s' is not valid JSON: %s",
					k, tool, tostring(parsed)
				)
			end
			decoded[k] = parsed
		else
			decoded[k] = v
		end
	end
	return decoded, nil
end

local NON_RECORDABLE: { [string]: boolean } = {
	performance = true,
	start_playtest_session = true,
	stop_playtest_session = true,
	create_script = true,
	write_script = true,
	patch_script = true,
}

local OP_ENVELOPE_KEYS: { [string]: boolean } = {
	id = true, tool = true, after = true, params = true, _decodedParams = true,
}

local MAX_LINE_LEN = 200
local SLICE_SECONDS = 0.004

local function clip(s: string): string
	if #s <= MAX_LINE_LEN then return s end
	return string.sub(s, 1, MAX_LINE_LEN - 1) .. "…"
end

function BatchTools.init(router: any)
	CommandRouter = router
end

local function parseRef(value: any): (string?, string?)
	if typeof(value) ~= "string" then
		return nil, nil
	end
	if string.sub(value, 1, 1) ~= "$" then
		return nil, nil
	end
	local id, rest = string.match(value, "^%$([%w_]+)(.*)$")
	if not id then
		return nil, nil
	end
	return id, rest
end

local function collectRefs(value: any, into: { [string]: boolean })
	if typeof(value) == "string" then
		local id = parseRef(value)
		if id then
			into[id] = true
		end
		return
	end
	if typeof(value) == "table" then
		for _, v in pairs(value) do
			collectRefs(v, into)
		end
	end
end

local function resolveRefs(params: any, results: { [string]: any }): any
	if typeof(params) == "string" then
		local refId, suffix = parseRef(params)
		if refId then
			local refResult = results[refId]
			if refResult and refResult.data and typeof(refResult.data) == "table" then
				local rootPath = refResult.data.path
				if rootPath then
					if suffix and suffix ~= "" then
						return rootPath .. suffix
					end
					return rootPath
				end
			end
		end
		return params
	end

	if typeof(params) ~= "table" then
		return params
	end

	local resolved = {}
	for key, value in params do
		resolved[key] = resolveRefs(value, results)
	end
	return resolved
end

local function topoSort(calls: { any }): ({ any }, string?)
	local sorted = {}
	local visited: { [string]: boolean } = {}
	local processing: { [string]: boolean } = {}
	local byId: { [string]: any } = {}
	local depsById: { [string]: { [string]: boolean } } = {}

	for index, call in ipairs(calls) do
		if not call.id or call.id == "" then
			-- An op nothing refers to needs no chosen id.
			call.id = "op" .. tostring(index)
		end
		local id = tostring(call.id)
		if byId[id] then
			return {}, "Duplicate batch op id '" .. id .. "'."
		end
		byId[id] = call

		local effectiveParams = {}
		local baseParams = call.params or {}
		for k, v in pairs(baseParams) do
			effectiveParams[k] = v
		end
		for k, v in pairs(call) do
			if not OP_ENVELOPE_KEYS[k] and effectiveParams[k] == nil then
				effectiveParams[k] = v
			end
		end

		local decodedForDeps, decodeErr = decodeJsonParams(call.tool, effectiveParams)
		if decodeErr then
			return {}, "Call '" .. id .. "': " .. decodeErr
		end
		call._decodedParams = decodedForDeps
		local deps: { [string]: boolean } = {}
		collectRefs(decodedForDeps, deps)
		if call.after and call.after ~= "" then
			deps[tostring(call.after)] = true
		end
		deps[id] = nil
		depsById[id] = deps
	end

	local visit
	visit = function(call: any): string?
		local id = tostring(call.id)
		if visited[id] then
			return nil
		end
		if processing[id] then
			return "Circular dependency detected involving call '" .. id .. "'."
		end
		processing[id] = true

		for depId in pairs(depsById[id]) do
			local dep = byId[depId]
			if not dep then
				return "Call '" .. id .. "' references unknown call '$" .. depId .. "'."
			end
			local err = visit(dep)
			if err then
				return err
			end
		end

		processing[id] = false
		visited[id] = true
		table.insert(sorted, call)
		return nil
	end

	for _, call in ipairs(calls) do
		local err = visit(call)
		if err then
			return {}, err
		end
	end

	return sorted, nil
end

function BatchTools.executeBatch(calls: { any }, context: any?): any
	if not CommandRouter then
		return { ok = false, error = "BatchTools not initialized (missing CommandRouter)." }
	end

	if typeof(calls) ~= "table" then
		return { ok = false, error = "Batch ops must be an array." }
	end

	if #calls == 0 then
		return { ok = true, display = "Batch: 0 operations (empty).", successCount = 0, totalCount = 0 }
	end

	if #calls > 200 then
		return { ok = false, error = "Batch too large: " .. #calls .. " operations (max 200). Split it into several batch_ops calls." }
	end

	for _, call in ipairs(calls) do
		if call.tool and NON_RECORDABLE[call.tool] then
			local isScriptEdit = call.tool == "create_script" or call.tool == "write_script" or call.tool == "patch_script"
			return {
				ok = false,
				error = "Tool '" .. call.tool .. "' is not allowed inside batch_ops "
					.. (if isScriptEdit
						then "(script edits need individual target and source verification). Call it outside the batch."
						else "(its effects can't be rolled back). Call it outside the batch."),
			}
		end
	end

	local sorted, sortErr = topoSort(calls)
	if sortErr then
		return { ok = false, error = sortErr }
	end

	local recording = Recording.begin("AI: Batch Operations")
	if not recording then
		return { ok = false, error = "Could not begin an undo recording (another may be active)." }
	end

	local results: { [string]: any } = {}
	local reverts: { any } = {}
	local summaries: { string } = {}
	local operations: { any } = {}
	local successCount = 0
	local failedAt: string? = nil
	local failureError: string? = nil
	local failedOpResolvedParams: any = nil
	local incompleteRevert = false

	local batchOk, batchErr = pcall(function()
		BatchContext.run(function()
			local sliceStart = os.clock()
			for index, call in ipairs(sorted) do
				if index > 1 and (os.clock() - sliceStart) >= SLICE_SECONDS then
					task.wait()
					sliceStart = os.clock()
				end
				if context and context.isCancelled() then
					error("Batch cancelled before operation " .. tostring(index) .. ".")
				end
				if context then
					context.progress(index - 1, #sorted, "Running " .. tostring(call.tool))
				end
				local resolvedParams = resolveRefs(call._decodedParams, results)
				local result = CommandRouter.dispatch(call.tool, resolvedParams, context)
				results[call.id] = result

				if result.success then
					successCount += 1
					if result.data and typeof(result.data) == "table" and typeof(result.data.revert) == "table" then
						for _, record in result.data.revert do
							table.insert(reverts, record)
						end
					elseif not (result.data and (result.data.skipped or result.data.unmodified)) then
						incompleteRevert = true
					end
					local pathPart = ""
					local resultPath: string? = nil
					if result.data and typeof(result.data) == "table" and result.data.path then
						resultPath = tostring(result.data.path)
						pathPart = " → " .. resultPath
					end
					table.insert(summaries, clip("+ " .. tostring(call.id) .. " " .. tostring(call.tool) .. pathPart))
					table.insert(operations, {
						id = tostring(call.id),
						tool = tostring(call.tool),
						ok = true,
						path = resultPath,
						skipped = result.data and result.data.skipped or nil,
						oldPath = result.data and result.data.oldPath or nil,
						display = if result.display then clip(tostring(result.display)) else nil,
					})
				else
					failedAt = tostring(call.id)
					failureError = result.error or "failed"
					failedOpResolvedParams = resolvedParams
					table.insert(
						summaries,
						clip("- " .. tostring(call.id) .. " " .. tostring(call.tool) .. ": " .. tostring(failureError))
					)
					table.insert(operations, {
						id = tostring(call.id),
						tool = tostring(call.tool),
						ok = false,
						display = clip(tostring(failureError)),
					})
					error("__batch_halt__")
				end
			end
			if context then context.progress(#sorted, #sorted, "Batch complete") end
		end)
	end)

	Recording.finish(recording, batchOk)

	if not batchOk then
		for _, record in reverts do
			if record.kind == "delete" and record.target then
				local inst = RevertStore.find(record.target.token)
				if inst then RevertStore.release(inst) end
			end
		end
	end

	if not batchOk and (failedAt == nil) and batchErr ~= nil then
		local msg = tostring(batchErr)
		if not string.find(msg, "__batch_halt__", 1, true) then
			return {
				ok = false,
				error = "Batch crashed: " .. msg,
				successCount = successCount,
				totalCount = #sorted,
			}
		end
	end

	local summary: string
	if failedAt then
		for _, operation in ipairs(operations) do
			operation.rolledBack = true
		end
		-- Include the resolved params of the failing op so the agent can
		-- fix and resubmit just that op without re-guessing ref values.
		local paramsStr = "(unavailable)"
		if failedOpResolvedParams ~= nil then
			local ok, encoded = pcall(function() return HttpService:JSONEncode(failedOpResolvedParams) end)
			if ok then paramsStr = clip(encoded) end
		end
		summary = string.format(
			"Batch: 0/%d applied — ALL rolled back, world is unchanged."
				.. "\nBatch halted at op '%s': %s"
				.. "\nResolved params of failing op: %s"
				.. "\n%d ops completed before failure (also rolled back):\n%s",
			#sorted,
			failedAt,
			tostring(failureError),
			paramsStr,
			successCount,
			table.concat(summaries, "\n")
		)
	else
		summary = string.format(
			"Batch: %d/%d succeeded\n%s",
			successCount,
			#sorted,
			table.concat(summaries, "\n")
		)
	end

	return {
		ok = failedAt == nil,
		display = summary,
		revert = if failedAt == nil and not incompleteRevert then reverts else nil,
		successCount = successCount,
		totalCount = #sorted,
		failedAt = failedAt,
		error = failureError,
		operations = operations,
		rolledBack = failedAt ~= nil,
		completedBeforeRollback = if failedAt then successCount else nil,
		totalPlanned = #sorted,
	}
end

return BatchTools
