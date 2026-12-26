/**
 * Skills: the guides the agent loads on demand. This page lists every skill
 * the host found, lets each be switched off, and opens the folder where the
 * user adds their own. Switches are saved through the integration settings
 * channel under the name "skills"; the host reads them on the next message.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { BookOpen, FolderOpen, LoaderCircle, RefreshCw, TriangleAlert } from "lucide-react";
import { hostClient } from "@/bridge/client";
import type { SkillInfo, SkillState } from "@/protocol/messages";
import { usePromptCommands } from "@/features/composer/promptCommands";
import { SettingsButton, SettingsGroup, SettingsPage, SettingsRow, StatusBadge, Toggle } from "./SettingsControls";

const GROUP_NOTES: Record<SkillInfo["source"], string> = {
  wright: "How to do each kind of work well with Wright's own tools.",
  vendored: "Roblox knowledge from the open-source roblox-brain project.",
  user: "Guides you wrote. The agent prefers these when one applies.",
};

function isSkillState(value: unknown): value is SkillState {
  const state = value as SkillState | undefined;
  return !!state && Array.isArray(state.skills) && Array.isArray(state.problems);
}

function sizeLabel(skill: SkillInfo): string {
  const pages = Math.max(1, Math.round((skill.chars + skill.referenceChars) / 3_000));
  return skill.referenceChars > 0 ? `about ${pages} pages` : "short";
}

/** The user's own slash commands: Markdown files in a folder beside their skills. */
function YourCommands() {
  const own = usePromptCommands((state) => state.commands).filter((command) => command.source === "custom");
  const problems = usePromptCommands((state) => state.problems);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openFolder = () => {
    setOpening(true);
    setError(null);
    void hostClient
      .request({ type: "open_commands_folder" })
      .then((ack) => {
        if (!ack.ok) setError(ack.error ?? "Wright could not open the commands folder.");
      })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not open the commands folder."))
      .finally(() => setOpening(false));
  };

  return (
    <SettingsGroup
      title="Your commands"
      keywords={["slash", "command", "commands", "prompt", "custom", "folder", ...own.map((command) => command.name)]}
      action={
        <SettingsButton variant="ghost" size="sm" disabled={opening} onClick={openFolder}>
          Open commands folder
        </SettingsButton>
      }
    >
      <div className="skills-group-note">Prompts you reuse. Type / at the start of a message to run one. Every skill that is on is a command too.</div>
      {error && <p role="alert" className="settings-alert">{error}</p>}
      {problems.length > 0 && (
        <div className="skills-problems" role="status">
          <TriangleAlert size={14} aria-hidden="true" />
          <ul>{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
        </div>
      )}
      {own.map((command) => (
        <SettingsRow key={command.name} label={`/${command.name}`} hint={command.description} align="start">
          {command.argumentHint && <span className="skills-size">{command.argumentHint}</span>}
        </SettingsRow>
      ))}
      {own.length === 0 && (
        <SettingsRow
          icon={<FolderOpen size={15} strokeWidth={1.7} />}
          label="Save a prompt as a command"
          hint="Add a Markdown file to the commands folder: ship-it.md becomes /ship-it. The README in that folder shows the format."
          align="start"
        >
          <StatusBadge tone="muted">None yet</StatusBadge>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

export function SkillsPage() {
  const [state, setState] = useState<SkillState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    void usePromptCommands.getState().refresh(true);
    void hostClient
      .request({ type: "get_skills" })
      .then((ack) => {
        if (ack.ok && isSkillState(ack.data)) {
          setState(ack.data);
          setError(null);
        } else {
          setError(ack.error ?? "Wright could not read the skills.");
        }
      })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not read the skills."))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  const groups = useMemo(() => {
    const byGroup = new Map<string, SkillInfo[]>();
    for (const skill of state?.skills ?? []) byGroup.set(skill.group, [...(byGroup.get(skill.group) ?? []), skill]);
    return [...byGroup].map(([title, skills]) => ({ title, skills, source: skills[0]!.source }));
  }, [state]);

  /** Save which skills are off, showing the change at once and undoing it if the save fails. */
  const setEnabled = (names: string[], enabled: boolean) => {
    if (!state || saving) return;
    const previous = state;
    const changed = new Set(names);
    const next: SkillState = {
      ...state,
      skills: state.skills.map((skill) => (changed.has(skill.name) ? { ...skill, enabled } : skill)),
    };
    setState(next);
    setSaving(true);
    setError(null);
    void hostClient
      .request({
        type: "set_integration",
        name: "skills",
        settings: { disabled: next.skills.filter((skill) => !skill.enabled).map((skill) => skill.name) },
      })
      .then((ack) => {
        if (ack.ok) return;
        setState(previous);
        setError(ack.error ?? "Wright could not save that change.");
      })
      .catch((reason) => {
        setState(previous);
        setError(reason instanceof Error ? reason.message : "Wright could not save that change.");
      })
      .finally(() => setSaving(false));
  };

  const openFolder = () => {
    setOpening(true);
    setError(null);
    void hostClient
      .request({ type: "open_skills_folder" })
      .then((ack) => {
        if (!ack.ok) setError(ack.error ?? "Wright could not open the skills folder.");
      })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not open the skills folder."))
      .finally(() => setOpening(false));
  };

  const total = state?.skills.length ?? 0;
  const on = state?.skills.filter((skill) => skill.enabled).length ?? 0;
  const hasOwn = groups.some((group) => group.source === "user");

  return (
    <SettingsPage
      title="Skills"
      keywords={["skills", "guides", "knowledge", "roblox-brain", "ui", "building", "playtest", "debugging", "research", "custom", "folder", "commands", "slash"]}
      headerAction={
        <div className="flex items-center gap-2">
          <SettingsButton size="sm" disabled={loading} onClick={load}>
            <RefreshCw size={13} className={loading ? "animate-spin" : undefined} aria-hidden="true" />
            Refresh
          </SettingsButton>
          <SettingsButton size="sm" variant="primary" disabled={opening} onClick={openFolder}>
            {opening ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <FolderOpen size={13} aria-hidden="true" />}
            Open skills folder
          </SettingsButton>
        </div>
      }
    >
      <div className="skills-intro">
        <span className="skills-intro-icon" aria-hidden="true">
          <BookOpen size={16} strokeWidth={1.7} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="skills-intro-title">
            {state ? `${on} of ${total} skills on` : loading ? "Reading skills…" : "Skills unavailable"}
          </p>
          <p className="skills-intro-copy">
            A skill is a guide the agent reads when a task calls for it: how to build UI, test a game, debug, research.
            Only a one-line summary of each is always in context, so leaving them on costs little.
          </p>
        </div>
      </div>

      {error && (
        <p role="alert" className="settings-alert">
          {error}
        </p>
      )}

      {state?.problems.length ? (
        <div className="skills-problems" role="status">
          <TriangleAlert size={14} aria-hidden="true" />
          <ul>
            {state.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {groups.map((group) => {
        const allOn = group.skills.every((skill) => skill.enabled);
        return (
          <SettingsGroup
            key={group.title}
            title={group.title}
            keywords={group.skills.flatMap((skill) => [skill.name, skill.description])}
            action={
              <SettingsButton
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => setEnabled(group.skills.map((skill) => skill.name), !allOn)}
              >
                {allOn ? "Turn all off" : "Turn all on"}
              </SettingsButton>
            }
          >
            <div className="skills-group-note">{GROUP_NOTES[group.source]}</div>
            {group.skills.map((skill) => (
              <SettingsRow
                key={skill.name}
                label={skill.name}
                hint={skill.description}
                keywords={[skill.group, sizeLabel(skill)]}
                align="start"
              >
                <span className="skills-size">{sizeLabel(skill)}</span>
                <Toggle
                  checked={skill.enabled}
                  disabled={saving}
                  label={`Use the ${skill.name} skill`}
                  onChange={(value) => setEnabled([skill.name], value)}
                />
              </SettingsRow>
            ))}
          </SettingsGroup>
        );
      })}

      {state && !hasOwn && (
        <SettingsGroup title="Your skills" keywords={["custom", "own", "write", "folder", "SKILL.md"]}>
          <SettingsRow
            icon={<FolderOpen size={15} strokeWidth={1.7} />}
            label="Teach Wright how you work"
            hint="Add a folder with a SKILL.md to the skills folder: your UI style, your project's structure, a workflow you repeat. The README in that folder shows the format."
            align="start"
          >
            <StatusBadge tone="muted">None yet</StatusBadge>
          </SettingsRow>
        </SettingsGroup>
      )}

      <YourCommands />
    </SettingsPage>
  );
}
