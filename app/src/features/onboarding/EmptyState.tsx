import { useLayoutEffect, useRef, useState } from "react";
import { ClassIcon } from "@/lib/classIcon";
import { useConnectionStore } from "@/state/connectionStore";
import { useComposerStore } from "@/state/composerStore";
import { Composer } from "@/features/composer/Composer";
import { currentMoments, type PromptMoment } from "@/features/composer/placeholderPrompts";
import { captureHome } from "@/features/workspace/homeMorph";
import { StudioConnectionSetup } from "./StudioConnectionSetup";
import { CloudPicker, useCloudTargets } from "@/features/composer/cloudTarget";
import type { QueueEntry } from "@/protocol/messages";
import { DISCLOSURE } from "./CloudStep";

const WORKSHOP_HEADLINES = [
  "What are we building?",
  "What's next for your game?",
  "What are you working on?",
  "What should we try in Studio?",
];

const HEADLINES: Record<PromptMoment, string[]> = {
  morning: ["Where should we start today?"],
  afternoon: ["What are we trying this afternoon?"],
  evening: ["What are we making tonight?"],
  lateNight: ["What are you working on tonight?"],
  weekend: ["What's the weekend project?"],
  monday: ["What should we build this week?"],
  friday: ["Anything you want to playtest?"],
};

function pickHeadline() {
  const options = [...WORKSHOP_HEADLINES, ...currentMoments().flatMap((moment) => HEADLINES[moment])];
  return options[Math.floor(Math.random() * options.length)];
}

export function EmptyState({ threadId, projectId }: { threadId: string | null; projectId?: string }) {
  const [headline] = useState(pickHeadline);
  const [picked, setPicked] = useState<QueueEntry["cloud"]>();
  const threadCloud = useCloudTargets(s => threadId ? s[threadId] : undefined);
  const cloud = threadId ? threadCloud : picked;
  const connection = useConnectionStore((s) => s.connection);
  const hostAlive = useConnectionStore((s) => s.hostAlive);
  const providerReady = useConnectionStore((s) => s.providerAuth.configured);
  const providerError = useConnectionStore((s) => s.providerError);
  // Hand the pane a last look at this screen, for it to play the chat in from.
  const home = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = home.current;
    return () => { if (node) captureHome(node); };
  }, []);
  const title = !providerReady
    ? "Connect a model provider"
    : providerError
      ? "Model provider needs attention"
      : headline;
  return (
    <div ref={home} className="chat-welcome">
      <div className="chat-welcome-content" data-ascii-clear>
        {hostAlive && cloud ? <>
          <div className="welcome-heading"><h1>What would you like to know?</h1></div>
          <Composer threadId={threadId} projectId={cloud.projectId} centered initialCloud={cloud} leaveCloud={() => setPicked(undefined)} />
          <p className="cloud-disclosure">{DISCLOSURE}</p>
        </> : !hostAlive || connection.status !== "connected" ? <>
          <StudioConnectionSetup />
          {hostAlive && <CloudPicker threadId={threadId} projectId={projectId} onPick={setPicked} />}
        </> : (
          <>
            <div className="welcome-heading"><h1>{title}</h1></div>
            <Composer threadId={threadId} projectId={projectId} centered />
            <StarterActions threadId={threadId} projectId={projectId} />
            {!threadId && <CloudPicker threadId={threadId} projectId={projectId} onPick={setPicked} />}
          </>
        )}
      </div>
    </div>
  );
}

const STARTERS = [
  { label: "Explore my game", icon: "DataModel", prompt: "Explore the structure of my game. Summarize the main systems and suggest where to start. Don't change anything yet." },
  { label: "Build a feature", icon: "Script", prompt: "Help me build a new feature in this game. First explore the existing systems, then ask me what I want to create." },
  { label: "Find an issue", icon: "ScriptDebugger", prompt: "Inspect my game's scripts for errors and likely bugs. Explain the findings before making changes." },
];

export function StarterActions({ threadId, projectId }: { threadId: string | null; projectId?: string }) {
  const providerReady = useConnectionStore((s) => s.providerAuth.configured);
  const providerError = useConnectionStore((s) => s.providerError);
  const connected = useConnectionStore((s) => s.connection.status === "connected");
  const setDraft = useComposerStore((s) => s.setDraft);
  const draftKey = threadId ?? `new:${projectId ?? "unknown"}`;
  const draft = useComposerStore((s) => s.drafts[draftKey]);
  if (!providerReady || providerError || !connected) return null;
  return <>
    <div className="starter-grid">
      {STARTERS.map(({ label, icon, prompt }) => <button key={label} type="button" disabled={!!draft?.text.trim()} onClick={() => setDraft(draftKey, { text: prompt, references: [] })}>
        <ClassIcon className={icon} size={13} />{label}
      </button>)}
    </div>
  </>;
}
