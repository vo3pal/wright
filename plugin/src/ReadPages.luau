--!strict
local HttpService = game:GetService("HttpService")
local ReadPages = {}
local pages: {[string]: any} = {}
local order: {string} = {}
local cachedBytes = 0
function ReadPages.first(scope: string, rows: {any}, limit: number, context: any?): any
  local bytes = 0
  for index, row in rows do
    bytes += #HttpService:JSONEncode(row)
    if index % 100 == 0 then if context and context.isCancelled() then error("Read cancelled.") end; task.wait() end
  end
  assert(bytes <= 8 * 1024 * 1024, "Read snapshot exceeds 8 MB; narrow the root or search query.")
  while #order > 0 and (#order >= 16 or cachedBytes + bytes > 16 * 1024 * 1024) do
    local old = table.remove(order, 1)
    cachedBytes -= pages[old].bytes; pages[old] = nil
  end
  local id = HttpService:GenerateGUID(false)
  pages[id] = {scope = scope, rows = rows, bytes = bytes, expires = os.clock() + 300}
  cachedBytes += bytes
  table.insert(order, id)
  return ReadPages.next(scope, id .. ":0", limit)
end
function ReadPages.next(scope: string, cursor: string, limit: number): any
  local id, offsetText = string.match(cursor, "^(.*):(%d+)$")
  local snapshot = if id then pages[id] else nil
  assert(snapshot and snapshot.scope == scope and snapshot.expires >= os.clock(), "Read cursor expired or belongs to another query. Restart the read.")
  local offset = tonumber(offsetText) or 0
  assert(offset <= #snapshot.rows, "Read cursor offset exceeds this snapshot.")
  local cap = math.clamp(limit, 1, 50)
  local last = math.min(#snapshot.rows, offset + cap)
  local rows = {}
  local chars = 0
  for index = offset + 1, last do
    local row = snapshot.rows[index]
    local size = #HttpService:JSONEncode(row)
    if #rows > 0 and chars + size > 6000 then last = index - 1; break end
    table.insert(rows, row); chars += size
  end
  return {items = rows, total = #snapshot.rows, complete = last >= #snapshot.rows,
    nextCursor = if last < #snapshot.rows then id .. ":" .. tostring(last) else nil}
end
return ReadPages
