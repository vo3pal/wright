--!nonstrict
-- Only numeric measurements and short labels leave Studio. In particular, do
-- not keep Instances, source text, raw heap paths or profiler JSON in a report.
local Players = game:GetService("Players")

local ProfileReport = {}
ProfileReport.__index = ProfileReport
local MAX_ROWS = 120

function ProfileReport.new(target, kind, match)
	local mask, phrases = {}, {}
	local function hide(label)
		if not label or label == "" then return end
		if label:match("^[%w_]+$") then
			mask[label] = true
		else
			-- Display names can contain spaces, punctuation or non-ASCII characters.
			phrases[(label:gsub("(%W)", "%%%1"))] = true
		end
	end
	for _, player in Players:GetPlayers() do
		hide(player.Name)
		hide(player.DisplayName)
		if player.UserId and player.UserId > 0 then hide(tostring(player.UserId)) end
		if player.Character then hide(player.Character.Name) end
	end
	return setmetatable({
		data = { target = target, kind = kind, sections = {}, notes = {}, capturedAt = DateTime.now().UnixTimestampMillis },
		mask = mask, phrases = phrases, match = string.lower(match or ""), labels = {},
	}, ProfileReport)
end

function ProfileReport:clean(label, limit)
	local text = tostring(label or ""):gsub("%c", " ")
	for phrase in self.phrases do text = text:gsub(phrase, "<player>") end
	text = text:gsub("Players%.[%w_]+", "Players.<player>")
	text = text:gsub("[%w_]+", function(word)
		if self.mask[word] then return "<player>" end
		return nil
	end)
	local n = limit or 220
	if #text > n then text = text:sub(1, (utf8.offset(text, 0, n) or n) - 1) .. "..." end
	return if utf8.len(text) then text else "[invalid label]"
end

function ProfileReport:note(message)
	local notes = self.data.notes
	local clean = self:clean(message, 300)
	if #notes < 16 and not table.find(notes, clean) then table.insert(notes, clean) end
end

function ProfileReport:section(name, unit, total)
	local result = { unit = unit, rows = {}, matched = 0, total = total }
	self.data.sections[name] = result
	self.labels[result] = { stack = name == "scriptStacks", seen = {} }
	return result
end

function ProfileReport:add(section, label, value, detail)
	if type(value) ~= "number" or not (math.abs(value) < math.huge) then
		section.truncated = true
		return
	end
	local name = self:clean(label)
	local extra = if detail then self:clean(detail, 320) else nil
	if self.match ~= "" and not string.find(string.lower(name .. " " .. (extra or "")), self.match, 1, true) then return end
	section.matched += 1
	local rows = section.rows
	-- Two different owners can collapse to one masked path. Detect collisions
	-- before ranking so even a duplicate below the cut prevents a false join.
	local labels = self.labels[section]
	local key = if labels.stack then extra or name else name
	local previous = labels.seen[key]
	if type(previous) == "table" then previous.ambiguous = true end
	labels.seen[key] = true
	if #rows >= MAX_ROWS then
		section.truncated = true
		if value < rows[MAX_ROWS].value then return end
	end
	local low, high = 1, #rows + 1
	while low < high do
		local i = math.floor((low + high) / 2)
		local row = rows[i]
		if row.value > value or (row.value == value and row.name <= name) then low = i + 1 else high = i end
	end
	if low <= MAX_ROWS then
		local entry = { name = name, value = value, detail = extra, ambiguous = if previous then true else nil }
		table.insert(rows, low, entry)
		labels.seen[key] = entry
		if #rows > MAX_ROWS then
			local removed = table.remove(rows)
			local old = if labels.stack then removed.detail or removed.name else removed.name
			if labels.seen[old] == removed then labels.seen[old] = true end
		end
	end
end

return ProfileReport
