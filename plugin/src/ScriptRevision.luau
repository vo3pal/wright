--!strict
-- Opaque revisions cover the whole live editor source, including unsaved edits.
local HttpService = game:GetService("HttpService")
local records: {[Instance]: {source: string, revision: string}} = setmetatable({}, {__mode = "k"}) :: any
local ScriptRevision = {}
function ScriptRevision.get(script: Instance, source: string): string
  local previous = records[script]
  if previous and previous.source == source then return previous.revision end
  local revision = HttpService:GenerateGUID(false)
  records[script] = {source = source, revision = revision}
  return revision
end
return ScriptRevision
