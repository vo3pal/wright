--!strict
-- What one running DataModel (the play server or the play client) printed
-- during a playtest, kept readable:
--   * LogService reports an error's stack as separate lines ("Stack Begin",
--     "Script '...', Line 4", "Stack End"). They are folded into the error.
--   * An error or warning that repeats (one per frame is common) is one entry
--     with a count, wherever the repeats fall. A print is merged only with the
--     same print just before it, so the order of different prints is kept.
-- Every change bumps the entry's `revision`, so a push loop can send only what
-- changed since its last send (a repeat sends the entry again with its count).
-- No Studio services are used here; PlaytestTools feeds it LogService lines.

local PlaytestCapture = {}

local MAX_ENTRIES = 5000
local MAX_MESSAGE = 16000
-- How long an error waits for its stack lines before it is recorded without them.
local TRACE_WAIT = 0.3

export type Entry = {
	sessionId: string,
	sequence: number,
	revision: number,
	timestamp: number,
	lastTimestamp: number,
	messageType: string,
	message: string,
	source: string,
	count: number,
	trace: string?,
}

type Pending = { message: string, messageType: string, timestamp: number, trace: { string }?, inTrace: boolean }

export type Capture = {
	sessionId: string,
	source: string,
	entries: { Entry },
	add: (self: Capture, message: string, messageType: string, timestamp: number) -> (),
	flush: (self: Capture, now: number?) -> (),
	latestRevision: (self: Capture) -> number,
	entriesAfter: (self: Capture, revision: number) -> { Entry },
	counts: (self: Capture) -> { errors: number, warnings: number, distinctErrors: number, distinctWarnings: number, entries: number },
}

local function ignored(message: string): boolean
	-- The plugin's own lines are not the game's output.
	return string.sub(message, 1, 8) == "[Wright]"
end

local function groupedAnywhere(messageType: string): boolean
	return messageType == "MessageError" or messageType == "MessageWarning"
end

function PlaytestCapture.new(sessionId: string, source: string): Capture
	local self: any = {
		sessionId = sessionId,
		source = source,
		entries = {},
		_byKey = {},
		_nextSequence = 0,
		_revision = 0,
		_pending = nil :: Pending?,
		_pendingSince = 0,
	}

	local function bump(entry: Entry)
		self._revision += 1
		entry.revision = self._revision
	end

	local function record(message: string, messageType: string, timestamp: number, trace: string?)
		if #message > MAX_MESSAGE then
			message = string.sub(message, 1, MAX_MESSAGE) .. "…"
		end
		local key = messageType .. "\0" .. message .. "\0" .. (trace or "")
		local existing: Entry? = nil
		if groupedAnywhere(messageType) then
			existing = self._byKey[key]
		else
			local last = self.entries[#self.entries]
			if last and last.messageType == messageType and last.message == message then
				existing = last
			end
		end
		if existing then
			existing.count += 1
			existing.lastTimestamp = timestamp
			bump(existing)
			return
		end
		self._nextSequence += 1
		local entry: Entry = {
			sessionId = self.sessionId,
			sequence = self._nextSequence,
			revision = 0,
			timestamp = timestamp,
			lastTimestamp = timestamp,
			messageType = messageType,
			message = message,
			source = self.source,
			count = 1,
			trace = trace,
		}
		bump(entry)
		table.insert(self.entries, entry)
		if groupedAnywhere(messageType) then
			self._byKey[key] = entry
		end
		if #self.entries > MAX_ENTRIES then
			local dropped = table.remove(self.entries, 1) :: Entry
			local droppedKey = dropped.messageType .. "\0" .. dropped.message .. "\0" .. (dropped.trace or "")
			if self._byKey[droppedKey] == dropped then
				self._byKey[droppedKey] = nil
			end
		end
	end

	local function settle()
		local pending: Pending? = self._pending
		if not pending then return end
		self._pending = nil
		local trace = if pending.trace and #pending.trace > 0 then table.concat(pending.trace, "\n") else nil
		record(pending.message, pending.messageType, pending.timestamp, trace)
	end

	function self.add(_: Capture, message: string, messageType: string, timestamp: number)
		if type(message) ~= "string" or ignored(message) then return end
		local pending: Pending? = self._pending
		if pending and messageType == "MessageInfo" then
			if message == "Stack Begin" and not pending.inTrace and not pending.trace then
				pending.inTrace = true
				pending.trace = {}
				return
			end
			if pending.inTrace then
				if message == "Stack End" then
					pending.inTrace = false
					settle()
				else
					table.insert(pending.trace :: { string }, message)
				end
				return
			end
		end
		settle()
		if messageType == "MessageError" then
			self._pending = { message = message, messageType = messageType, timestamp = timestamp, inTrace = false }
			self._pendingSince = timestamp
			return
		end
		record(message, messageType, timestamp, nil)
	end

	-- Record an error still waiting for stack lines once it has waited long
	-- enough, or at once when `now` is nil (the session is ending).
	function self.flush(_: Capture, now: number?)
		if self._pending and (now == nil or now - self._pendingSince >= TRACE_WAIT) then
			settle()
		end
	end

	function self.latestRevision(_: Capture): number
		return self._revision
	end

	function self.entriesAfter(_: Capture, revision: number): { Entry }
		local result = {}
		for _, entry in self.entries do
			if entry.revision > revision then
				table.insert(result, entry)
			end
		end
		return result
	end

	function self.counts(_: Capture)
		local errors, warnings, distinctErrors, distinctWarnings = 0, 0, 0, 0
		for _, entry in self.entries do
			if entry.messageType == "MessageError" then
				errors += entry.count
				distinctErrors += 1
			elseif entry.messageType == "MessageWarning" then
				warnings += entry.count
				distinctWarnings += 1
			end
		end
		return { errors = errors, warnings = warnings, distinctErrors = distinctErrors, distinctWarnings = distinctWarnings, entries = #self.entries }
	end

	return self :: Capture
end

return PlaytestCapture
