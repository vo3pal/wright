/**
 * What to do when Studio will not connect: the plugin's row, so it can be
 * installed from here, then the usual causes, one line each. File details
 * (version, folder, hash) are in Settings, Studio.
 */
import { useConnectionStore } from "@/state/connectionStore";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { useUiStore, type SettingsSection } from "@/state/uiStore";
import { StudioPluginCard } from "./StudioPluginCard";
import { studioConnectionPresentation } from "./studioConnection";
import "./studioConnection.css";

const PROBLEMS: Array<{ problem: string; fix: string }> = [
  { problem: "Studio is open on the start page", fix: "Open any place in Studio (a published experience or a new Baseplate) — Roblox Studio only loads plugins once a place is open." },
  { problem: "Studio was open when the plugin was installed", fix: "Close Studio and open it again so it loads the plugin." },
  { problem: "No Wright button in Studio", fix: "Look in the Plugins tab; if it is not there, install the plugin above and restart Studio." },
  { problem: "The plugin was turned off", fix: "Click Wright in Studio’s Plugins tab to open the Wright panel, then click Connect." },
  { problem: "Studio won’t come to the front, or runs as Administrator", fix: "Switch to Studio from your taskbar. If Studio runs as Administrator, close it and open it normally so it uses the same Windows user and plugins folder." },
  { problem: "Studio says “Update the Wright plugin”", fix: "Update the plugin above, then restart Studio." },
  { problem: "Studio on standby", fix: "Another Studio window holds the connection; close it, or work in that one." },
];

export function StudioHelp({ onNavigate, showPlugin = true }: {
  /** Open a settings page. The caller closes whatever this list is shown in. */
  onNavigate?: (section: SettingsSection) => void;
  /** Settings shows the plugin's row in a group of its own. */
  showPlugin?: boolean;
}) {
  const plugin = useStudioPluginStore((state) => state.plugin);
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const bridgeError = useConnectionStore((state) => state.bridgeError);
  const openSettings = useUiStore((state) => state.openSettings);
  const presentation = studioConnectionPresentation(connection, hostAlive);
  const navigate = onNavigate ?? openSettings;
  const feedback = bridgeError ?? presentation.detail;

  return (
    <div className="studio-help">
      {showPlugin && <StudioPluginCard showRecheck />}
      {showPlugin && feedback && <p className="studio-connection-feedback needs-attention" role="alert">{feedback}</p>}
      <dl className="studio-help-list">
        {PROBLEMS.map(({ problem, fix }) => (
          <div key={problem}>
            <dt>{problem}</dt>
            <dd>{fix}</dd>
          </div>
        ))}
        <div>
          <dt>Studio says “Waiting for Wright”</dt>
          <dd>Restart Wright’s connection service in <button type="button" onClick={() => navigate("advanced")}>Advanced settings</button>.</dd>
        </div>
        {plugin?.state === "unavailable" && (
          <div>
            <dt>Plugin check unavailable</dt>
            <dd>Installing the plugin needs the Wright desktop app on Windows; if it reports a file error, close Studio and check again.</dd>
          </div>
        )}
      </dl>
    </div>
  );
}
