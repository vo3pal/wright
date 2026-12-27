--!strict
-- Suppression flag so nested bulk operations skip opening their own undo
-- recordings while an outer batch recording is already active.
--
-- The flag belongs to the coroutine running the batch. Every command runs in
-- its own coroutine, so a command from another chat that arrives while a
-- batch is yielding never mistakes itself for part of that batch: it opens its
-- own recording (or fails to), and can never be rolled back with it.

local BatchContext = {}

local _depth: { [thread]: number } = setmetatable({}, { __mode = "k" }) :: any

-- True while this coroutine's bulk operation has opened the outer recording.
-- Sub-tools must skip their own TryBeginRecording in this case.
function BatchContext.isSuppressed(): boolean
	return (_depth[coroutine.running()] or 0) > 0
end

-- Run `fn` with the suppression flag set for the calling coroutine. Nested
-- calls are supported: the flag stays set as long as any caller is active.
-- The flag is always cleared on exit, even if `fn` errors, so a failing batch
-- never leaves the coroutine permanently suppressed.
function BatchContext.run<T>(fn: () -> T): T
	local thread = coroutine.running()
	_depth[thread] = (_depth[thread] or 0) + 1
	local ok, result = pcall(fn)
	local remaining = (_depth[thread] or 1) - 1
	if remaining > 0 then
		_depth[thread] = remaining
	else
		_depth[thread] = nil :: any
	end
	if not ok then
		error(result, 0)
	end
	return result :: T
end

return BatchContext
