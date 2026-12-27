# Wright research: full reference

## 1. Looking up an API in the docs

`search_roblox_docs` finds; `read_roblox_docs` gives the full page.

| You need | Search | Then read |
| --- | --- | --- |
| A method's signature | `"TweenService:Create"` | the id it returns |
| A property's type or default | `"Humanoid.WalkSpeed"` | the member |
| Which enum items exist | `"Enum.Material"` with `kind: "enum"` | the enum |
| Which class has a feature | the intent: `"play a sound at a position"` | the best class or guide |
| A complete pattern | the topic with `kind: "guide"` | the guide, which has example code |
| Why Studio rejected a member | the exact name from the error | the class, to see the real member |

Inherited members resolve, so `"Part.Anchored"` works. Deprecated APIs are hidden unless you pass `includeDeprecated`; when old code uses one, read it with that flag to find the documented replacement.

Read the parts that bite: whether a method yields, what it returns when nothing is found, which side (server or client) may call it, and the "plugin only" or "not replicated" tags.

## 2. Researching on the DevForum

Use it for what the docs do not say: how a system is usually built, known limits, why something fails in practice, and announcements of changes.

1. `search_devforum` once with the problem in plain words. The tool merges title and post searches itself, so do not rephrase the same idea several times.
2. Pick one or two threads whose titles match the task. Prefer solved threads, several replies, and recent dates.
3. `read_devforum_topic` on each. It shows the question, the marked solution and the most-liked replies. Use `postNumbers` for replies it lists but did not show, and the printed `read_devforum_post` call to finish a post that was cut.
4. For a long resource thread (a popular module), pass `topicId` to search inside it.

Useful filters: `category: "community-resources"` or `scope: "first_posts"` for modules and tutorials; `category: "announcements"` with `lastDays` for platform changes; `status: "solved"` when only fixes matter.

Judge what you read:

- A marked solution can be wrong, partial or outdated. Read the replies after it.
- Dates matter. Code from before 2021 often uses `wait()`, `Ray.new` with `FindPartOnRay`, `BodyVelocity`, `Blacklist`/`Whitelist`, or `SetCore` calls that changed.
- Staff replies and announcement posts outrank community answers on how the engine behaves.
- One confident post is a lead. Two independent threads that agree, or the docs, make it a finding.

## 3. Settling it by experiment

When a claim is cheap to test, test it. In edit mode `run_luau` answers in one call and undoes itself if it errors.

Does a property exist, and what type is it:

```lua
local part = Instance.new("Part")
local ok, value = pcall(function()
	return part.CollisionGroup
end)
return { exists = ok, type = ok and typeof(value) or nil, value = ok and tostring(value) or nil }
```

What does a call return:

```lua
local result = workspace:Raycast(Vector3.new(0, 50, 0), Vector3.new(0, -100, 0))
return result and { hit = result.Instance:GetFullName(), y = result.Position.Y } or "nothing hit"
```

Which items does an enum have:

```lua
local names = {}
for _, item in Enum.EasingStyle:GetEnumItems() do
	table.insert(names, item.Name)
end
return table.concat(names, ", ")
```

Do not parent test instances to the place: create them unparented, as above, and they vanish with the snippet. Runtime behaviour (physics, replication, events firing) needs a playtest with `target: "server"` or `"client"`.

An experiment in this Studio version beats an old forum post about the same thing.

## 4. Researching this project

Questions about the user's game are answered from the place, not from the web.

- Where is something defined or used: `grep`.
- How is the project organised: `get_tree` on the script services, `list_scripts`.
- What conventions does it follow: read two or three existing scripts of the same kind before writing a new one, and match them.
- What did earlier chats establish: project memory in your context; treat it as a hint and confirm against the place.

Save a stable fact you had to work to discover with `remember_project` when it is available: "currency lives in `ServerStorage.PlayerData`", not a transient observation.

## 5. When sources disagree

| Conflict | Go with |
| --- | --- |
| Docs versus memory | Docs |
| Docs versus an old forum post | Docs |
| Docs versus a recent staff post or announcement | The staff post for current behaviour; mention the docs may lag |
| Docs versus your own test in Studio | The test for behaviour; note the discrepancy |
| Two forum answers | The later one that explains why, then test |
| A skill versus what the place does | The place; the skill is general guidance |

If it stays unsettled and matters for the task, tell the user what is uncertain and which option you chose.

## 6. Reporting research

When the user asked for research, the findings are the product:

- Lead with the answer, then the evidence.
- Separate what the docs state, what the community reports, and what you tested here.
- Give links: docs pages, and forum posts with their dates.
- State confidence plainly: confirmed by test, documented, or reported by one source.
- End with the recommendation for this project, not a list of everything you read.

When research only supported a build task, one sentence is enough: what you checked and what it changed in your approach.
