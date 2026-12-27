# Profiling in a Wright playtest

## 1. Frame time, physics and network

**Prefer the native tools.** Example exercise for a stutter when the inventory opens:

1. Start your own `start_playtest` with `{"mode":"play"}`. Let assets settle with `wait`. For startup problems use `{"mode":"play","profile":"both"}` instead: lightweight recording begins with the runtime plugins, not before Studio loads them. Stop each side to collect those startup samples before recording again.
2. Call `profile_performance` with `{"target":"client","action":"start","label":"inventory idle","seconds":60}`. Measure a quiet interval, then `{"target":"client","action":"stop"}`. Keep the captureId. The duration is a safety limit, not a blocking wait.
3. Start a second recording in the same state. Call `profile_performance` with `{"target":"client","action":"mark","label":"open inventory"}` just **before** the trigger. Use `ui_snapshot` and `ui_click` on the actual button. Confirm the effect, mark the close and repeat. Don't synthesize a purchase or other irreversible action.
4. Stop with `{"target":"client","action":"stop","baseline":"<idle ID>"}`. Inspect a spike with `inspect_performance` using `{"captureId":"<action ID>","section":"frames","atMs":1300,"limit":9}`. Omit atMs for the worst interval. Section samples and match "Receive" show periodic traffic, not per-packet timing. Use the server target for server work. If recording both, finish both before expensive analysis; actions and capture windows on each side are not precisely synchronized.
5. Reproduce with CPU or MicroProfiler options only if needed (section 5). Stop tests you started using `stop_playtest`. After an authorized fix, replay the same **action** recording (not just idle). Use `compare_performance` with `{"captures":["<before ID>","<after ID>"],"section":"timing"}`. Check the absolute change, sample size and run-to-run variation. If a capture ID is lost, call `inspect_performance` without arguments. IDs are local, not files; after eviction, a host restart or an agent/project switch, remeasure.

**Fallback only** if native profiling isn't available: run this with `run_luau` on the client, then separately on the server for the same scenario. The events measure spacing, not CPU work. This short sample is for sustained conditions. It won't capture a click sent by the *next* tool call.

```luau
local run = game:GetService("RunService")
assert(run:IsRunning(), "Use a playtest target")
local client = run:IsClient()
local signal = if client then run.PreRender else run.Heartbeat
local stats = game:GetService("Stats")
local fields = if client then {"RenderCPUFrameTime", "RenderGPUFrameTime"}
    else {"HeartbeatTime", "PhysicsStepTime"}
local samples = {interval = {}}
for _, key in fields do samples[key] = {} end
local budget = 1000 / 60
local over, sum, worstAt, worst = 0, 0, 0, 0
signal:Wait()
local start = os.clock()
for i = 1, 600 do
    local ms = signal:Wait() * 1000
    table.insert(samples.interval, ms)
    sum += ms
    if ms > budget then over += 1 end
    if ms > worst then worst, worstAt = ms, i end
    for _, key in fields do
        local ok, seconds = pcall(function() return stats[key] end)
        if ok and seconds > 0 then table.insert(samples[key], seconds * 1000) end
    end
    if os.clock() - start >= 3 then break end
end
local n = #samples.interval
local report = {side = if client then "client" else "server",
    seconds = sum/1000, intervals = n, overBudget = over, budgetMs = budget,
    worstSample = worstAt, meanHz = if sum > 0 then n*1000/sum else nil}
for key, series in samples do
    table.sort(series)
    local count = #series
    if count > 0 then
        report[key .. "Ms"] = {n=count, p50=series[math.ceil(count*0.5)],
            p95=series[math.ceil(count*0.95)], max=series[count]}
    else
        report[key .. "Ms"] = "no positive readings"
    end
end
report.endSample = {send=stats.DataSendKbps, receive=stats.DataReceiveKbps,
    physicsSend=stats.PhysicsSendKbps, physicsReceive=stats.PhysicsReceiveKbps,
    moving=stats.MovingPrimitivesCount, contacts=stats.ContactsCount}
if client then
    report.endSample.draws = stats.SceneDrawcallCount
    report.endSample.triangles = stats.SceneTriangleCount
    local player = game:GetService("Players").LocalPlayer
    if player then report.endSample.networkRttMs = player:GetNetworkPing()*1000 end
end
return report
```

Adjust the budget to the intended rate. Don't call slight jitter around 16.67 ms a dropped frame. Compare p95 and worst frames as well as the mean. Identify whether a rise is in client render work, server scheduler/physics or neither. Render times can lag the frame, overlap each other and include waits; don't add them. Server HeartbeatTime is scheduler job time, not the elapsed interval. `endSample` is one reading, not the peak. Roblox documents these traffic counters as KB/s despite their names. Ping excludes replication queues, scripts and processing. Measure those separately. Background throttling, loading, Studio plugins and the probe itself can cause spikes.

## 2. Memory trend and leak test

Measure one side at a time. Warm the snippet runner and the feature. Compare the same quiet state before and after repeated open/close, spawn/despawn or round/reset cycles. For example take checkpoints after 0, 5, 10 and 15 cycles with equal recovery time using `wait`. Include a no-action run of similar length. Track the floor after cleanup, not the peak during use.

Use `performance_snapshot` with `{"target":"client","view":"memory","label":"after 5"}` at each checkpoint, outside timed recordings. Compare the IDs chronologically with `compare_performance`, e.g. section retained, scripts or memoryTags. A separate view stats is cheaper when you only need counters. Match the same script and class, not the same rank. Missing or ambiguous is not zero. If the owner drops below the cut, repeat with match on every snapshot. Capture one section at a time for expensive scenes.

For a lead use `performance_snapshot` with `{"target":"client","view":"heap","match":"Inventory"}`. Inspect roots, unparented, ownership and categories. This runs GC in a Wright playtest, so keep it separate from ordinary trend measurements. Paths run from an object toward a holder. They are masked examples; an upvalue that still points to an old UI is a lead, not proof of who created it. Parent ownership bytes include children. A table leak may have no detached instances.

Fallback Stats snippet:

```luau
local s = game:GetService("Stats")
local out = {processMB=s:GetTotalMemoryUsageMb(), heapKB=gcinfo(),
    instances=s.InstanceCount, tracking=s.MemoryTrackingEnabled}
if out.tracking then
    local tags = {}
    for _, tag in Enum.DeveloperMemoryTag:GetEnumItems() do
        local ok, mb = pcall(function() return s:GetMemoryUsageMbForTag(tag) end)
        tags[tag.Name] = if ok then mb else "unavailable"
    end
    out.tagsMB = tags
end
return out
```

`gcinfo()` is the current Luau heap, not this script's memory. Process MB need not equal the sum of tags. InstanceCount includes objects not parented to the game. Flat zero tags during startup can be uninformative even when tracking is on. Signals measures memory, not a count of connections. Don't try to force collection.

If growth persists, use section 3. Inspect caches, event handlers connected on each spawn, tasks that never cancel, tables keyed by departed players and animation tracks held after despawn. A holding script need not have created the object. A bounded pool that levels off is different from one new batch retained every cycle. A strong diagnosis ties growth per cycle to an owner, identifies the missing cleanup, and shows that the same reproduction plateaus after a fix. Otherwise report suspected retention, not a confirmed leak.

## 3. Script memory, retained instances and assets

Use `performance_snapshot` outside a timing window. Choose view memory with section scripts or retained, or view scene with section audio, animations, collision or instances. Omit section for an overview. A snapshot match filters before ranking; `inspect_performance` filters already saved rows. Totals cover the whole view. Shared assets are charged once, not once per owner. Do not infer a byte unit from an undocumented size.

For the following fallback snippet, change `view` to `ScriptMemory` (bytes per script), `UnparentedInstances` (counts by holding script and class), `InstanceComposition` (counts by category and class), `AudioMemory` or `AnimationMemory` (loaded bytes by asset). Use `match` to follow the same owner or asset across checkpoints even below the top list. Don't subtract two unrelated top lists. An omitted row is not necessarily zero.

```luau
local view, match = "UnparentedInstances", ""
local ok, root = pcall(function()
    local s = game:GetService("SceneAnalysisService")
    return s["Get" .. view .. "Async"](s)
end)
if not ok then return {unavailable=view, reason=tostring(root)} end
local characters = {}
for _, player in game:GetService("Players"):GetPlayers() do
    characters[player.Name] = true
    if player.Character then characters[player.Character.Name] = true end
end
local function clean(name)
    local text = tostring(name):gsub("Players%.[^.]+%.", "Players.<player>.")
    text = text:gsub("[^.]+", function(part) return if characters[part] then "<character>" else part end)
    return text:sub(1, 120)
end
local rows, matches = {}, 0
local function visit(node, parent)
    if node.Children and #node.Children > 0 then
        for _, child in node.Children do visit(child, node.Name) end
    elseif node ~= root and type(node.Size) == "number" then
        local key = clean(node.Name)
        if view == "UnparentedInstances" or view == "InstanceComposition" then
            key = clean(parent) .. " / " .. key
        end
        if node.AssetId and node.AssetId ~= node.Name then key ..= " " .. clean(node.AssetId):sub(1,64) end
        if node.Owners and node.Owners[1] then
            key ..= " owner: " .. clean(node.Owners[1].Name) .. " (" .. #node.Owners .. " owners)"
        end
        if not string.find(key, match, 1, true) then return end
        matches += 1
        local pos = 1
        while rows[pos] and (rows[pos].size > node.Size or
            (rows[pos].size == node.Size and rows[pos].key <= key)) do pos += 1 end
        if pos > 8 then return end
        table.insert(rows, pos, {key=key, size=node.Size})
        if #rows > 8 then table.remove(rows) end
    end
end
visit(root, "")
return {view=view, wholeViewTotal=root.Size, matchingRows=matches, top=rows}
```

Asset rows show at most one example owner. For shared assets inspect the matched entry's other owners separately; don't charge the full asset to each owner. Watch for Studio plugins and CoreGui, not just game assets. Names are shortened and common player paths masked; ambiguous rows need a more specific check. Unknown unparented references can be pending collection. Scene Analysis may return a total without an itemized breakdown. If unavailable or empty, report that and fall back to the trend and scoped counts. The Developer Console's Luau Heap snapshots can show pinning paths; Wright's ordinary game snippets can't call the plugin-only heap service.

## 4. Rendering and what changed

For edit changes, use `performance_snapshot` with `{"target":"edit","view":"inventory","root":"Workspace.Lobby"}` before and after. Compare two IDs in the same edit DataModel. It tracks identity, name, parent, source hashes and selected cost-related fields, not every property. Narrow the root if capped; moving across that boundary is not necessarily creation/deletion. Intervening Wright operations are not a history of user edits, undos or a proof of causation.

On the play client, face the problem area and let streaming settle. Compare with a control view at the same quality, resolution and distance. Repeat the original view to check reproducibility. Use view scene with section triangles for rendered triangles and draw calls per pass. Fallback:

```luau
local ok, root = pcall(function()
    return game:GetService("SceneAnalysisService"):GetTriangleCompositionAsync()
end)
if not ok then return {unavailable=tostring(root)} end
local passes = {}
for _, row in root.Children or {} do passes[row.Name] = row.Sizes end
return {total=root.Sizes, passes=passes}
```

This is rendered work by pass, not a list of expensive models. Check transparent effects, particles, shadows, UI, terrain and opaque geometry separately. Compare a suspected subsystem enabled vs disabled only in an authorized controlled test. Many triangles don't prove a GPU bottleneck. Look for a corresponding timing change.

To audit additions, compare the same bounded `get_tree` roots, relevant `get_properties` values and paged `list_scripts` inventories in edit mode before and after. Check actual diffs with `read_script` and the run's successful changes. Revisions are session-local. Don't count a move as a new object just because its path changed; duplicate names are ambiguous. Inspect runtime-only clones on the right side with `run_luau`, not against an edit-mode baseline. A client's stream-in is not necessarily a server creation. Without a previous inventory, version or change record, do not claim who added something or when.

## 5. MicroProfiler and script CPU

To study an existing live or paused window, use `performance_snapshot` with view microprofiler on the connected target. No game module is needed. For a fresh replay in your own test use `profile_performance` with `{"action":"start","target":"client","scripts":true,"microprofiler":true,"spikeMs":45}`. Check whether each profiler actually started. If Studio already has another capture, leave it alone. Stop after reproducing. If no spike triggers, the MicroProfiler reads the latest window at stop, not the whole test.

Use `inspect_performance` section scriptSelf for sampled self CPU, scriptCpu for inclusive cost, scriptStacks for paths, engineCpu for entries without game source. Units are CPU ms per second of sampling, not frame ms. A function line is a source location, not necessarily the slow statement. Short work can be missed. Distinguish game code from CoreScripts and plugin overhead.

MicroProfiler is Studio-wide, even when the triggering interval is client-only. Arm it on one side only. After eight warm-up samples, the first qualifying interval triggers a freeze five samples later. Only the latest 32 frames are examined. Inspect microFrames, microCpu, microLabels, microWaits, microGpu or microCounters. Use the absolute frame ID with view microprofiler and frame to follow up while the window still exists. Never substitute a recorder sample number or a mark for that ID. Only attribute a scope to its own frame. Spans are inclusive; missing cross-frame work and GPU samples remain unknown. Counters can be from a different frame. Profile with one setting at a time if overhead matters.

Legacy fallback only: an ordinary playtest snippet cannot use Studio Assistant's built-in LibMP shortcut. Only use the following if the user has a **trusted official LibMP module** at this verified path and a capture is already running or paused. Don't require a module just because its name matches. Don't enable, clear or overwrite someone's recording. Wright's chat does not parse a local dump by filename.

This reads a small window without changing capture settings. It reports **complete CPU frame intervals**, not active CPU time. It looks for long complete scopes on the slowest frame with a main-thread log. If `scopeFrame` differs from `frame`, those spans do **not** explain the worst frame. It excludes cross-frame spans, other workers and GPU work, and caps the walk. Use the detailed timeline to investigate those separately.

```luau
local mp = require(game:GetService("ReplicatedStorage").LibMP)
assert(mp.Control:IsBackendReady(), "LibMP backend unavailable")
local session = mp.Session.OpenFromLiveData()
if not session then return "No MicroProfiler session" end
local iter
local ok, result = pcall(function()
    assert(session:IsValid(), "Invalid session")
    local last = session:GetFrameIdMax()
    local first = math.max(1, session:GetFrameIdMin(), last - 31)
    local scale = session:FetchGlobalDesc().TickToMsCpu
    local main = session:FindThreadId("*RBX Main*")
    local scopeFrame, scopeMs = nil, 0
    local times, worstMs, worstId = {}, 0, nil
    for id = first, last do
        local f = session:FetchFrameDesc(id)
        if f and not f.IsIncomplete and not f.IsPaused then
            local ms = (f.TickEndCpu - f.TickStartCpu) * scale
            if ms > 0 then
                table.insert(times, ms)
                if ms > worstMs then worstMs, worstId = ms, id end
                if ms > scopeMs then
                    for _, log in f.ThreadLogs do
                        if log.ThreadId == main and not log.IsRemoved and log.LogEntriesNum > 0 then
                            scopeFrame, scopeMs = id, ms
                            break
                        end
                    end
                end
            end
        end
    end
    if not worstId then return "No complete active frames" end
    table.sort(times)
    local out = {n=#times, medianMs=times[math.ceil(#times/2)], worstMs=worstMs, frame=worstId}
    if not scopeFrame then out.note = "No main thread log"; return out end
    out.scopeFrame, out.scopeFrameMs = scopeFrame, scopeMs
    iter = session:CreateLogIterator()
    iter:Configure({ThreadIds={main}})
    iter:RewindTo(scopeFrame, scopeFrame)
    local state, longest, steps = iter:GetState(), {}, 0
    while iter:Step() do
        steps += 1
        if steps > 20000 then out.partial = true; break end
        if state:IsExit() and not state:ThreadStackIsUnderflowed() and not state:ThreadStackWasOverflowed() then
            local entry = iter:GetCurrentThreadStackElement(state:ThreadStackDepth())
            if entry and entry:EnterFrameId() == scopeFrame then
                local id = state:TimerId()
                local ms = (state:Timestamp() - entry:EnterTimestamp()) * scale
                longest[id] = math.max(longest[id] or 0, ms)
            end
        end
    end
    local rows = {}
    for id, ms in longest do table.insert(rows, {id=id, inclusiveMs=ms}) end
    table.sort(rows, function(a,b) return a.inclusiveMs > b.inclusiveMs end)
    if #rows == 0 then out.note = "No complete main-thread scopes in this frame" end
    out.main = {}
    for i=1, math.min(#rows, 6) do
        local row = rows[i]
        row.timer = session:FetchTimerDesc(row.id).TimerName:sub(1, 96)
        table.insert(out.main, row)
    end
    return out
end)
if iter then iter:Dispose() end
session:Dispose()
if not ok then return {unavailable=tostring(result)} end
return result
```

These are maxima of individual inclusive spans. Nested scopes overlap; don't sum them, mistake a wait for work or blame the largest parent. Studio can include editor and plugin work. Use a timeline or Script Profiler to resolve a suspect call stack. `debug.profilebegin` and `debug.profileend` label synchronous code; they don't return timings. Only instrument with permission, avoid spanning yields and balance every exit. `os.clock()` measures elapsed time, not sampled CPU. Developer Console Script Profiler samples running functions, not sleeping threads. Its service requires plugin privileges, not available to these playtest snippets.
