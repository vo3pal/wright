export interface CreationRecord {
  path: string;
  className: string;
  timestamp: number;
}

export interface UIStateSnapshot {
  mountedGuis: Array<{
    name: string;
    path: string;
    instanceCount: number;
    createdAt: number;
  }>;
  recentCreations: CreationRecord[];
  recentScripts: Array<{
    path: string;
    action: "created" | "written" | "patched";
    timestamp: number;
  }>;
}

const MAX_RECENT_CREATIONS = 20;
const MAX_RECENT_SCRIPTS = 10;
const UNSCOPED_PROJECT = "__unscoped__";

function emptySnapshot(): UIStateSnapshot {
  return { mountedGuis: [], recentCreations: [], recentScripts: [] };
}

/** Project-keyed UI context. Data from one Studio place never enters another. */
export class UIState {
  private readonly projects = new Map<string, UIStateSnapshot>();
  private projectId = UNSCOPED_PROJECT;

  get activeProjectId(): string | null {
    const current = this.current();
    return current === UNSCOPED_PROJECT ? null : current;
  }

  setProject(projectId: string | null): void {
    this.projectId = projectId && projectId.trim() ? projectId : UNSCOPED_PROJECT;
  }

  private current(): string {
    return this.projectId;
  }

  /** A place was published under a new identity: what was recorded for it carries over. */
  rename(from: string, to: string): void {
    const state = this.projects.get(from);
    if (!state || from === to) return;
    this.projects.delete(from);
    if (!this.projects.has(to)) this.projects.set(to, state);
    if (this.projectId === from) this.projectId = to;
  }
  restore(snapshots: Record<string, UIStateSnapshot>): void {
    for (const [id, state] of Object.entries(snapshots)) this.projects.set(id, {
      mountedGuis: state.mountedGuis.slice(-20), recentCreations: state.recentCreations.slice(-MAX_RECENT_CREATIONS), recentScripts: state.recentScripts.slice(-MAX_RECENT_SCRIPTS),
    });
  }
  serialize(): Record<string, UIStateSnapshot> { return Object.fromEntries([...this.projects.keys()].map((id) => [id, this.snapshot(id)])); }
  movePath(oldPath: string, newPath: string): void {
    const state = this.state();
    for (const item of [...state.mountedGuis, ...state.recentScripts, ...state.recentCreations]) {
      if (item.path === oldPath || item.path.startsWith(oldPath + ".") || item.path.startsWith(oldPath + "/")) item.path = newPath + item.path.slice(oldPath.length);
    }
  }

  private state(projectId = this.current()): UIStateSnapshot {
    let state = this.projects.get(projectId);
    if (!state) {
      state = emptySnapshot();
      this.projects.set(projectId, state);
    }
    return state;
  }

  addGui(name: string, path: string, instanceCount: number): void {
    const state = this.state();
    state.mountedGuis = state.mountedGuis.filter((item) => item.path !== path);
    state.mountedGuis.push({ name, path, instanceCount, createdAt: Date.now() });
    state.mountedGuis = state.mountedGuis.slice(-20);
  }
  removePath(path: string): void {
    const state = this.state();
    const keep = (item: {path: string}) => item.path !== path && !item.path.startsWith(path + ".") && !item.path.startsWith(path + "/");
    state.mountedGuis = state.mountedGuis.filter(keep);
    state.recentScripts = state.recentScripts.filter(keep);
    state.recentCreations = state.recentCreations.filter(keep);
  }

  addCreation(path: string, className: string): void {
    const state = this.state();
    state.recentCreations.push({ path, className, timestamp: Date.now() });
    if (state.recentCreations.length > MAX_RECENT_CREATIONS) {
      state.recentCreations = state.recentCreations.slice(-MAX_RECENT_CREATIONS);
    }
  }

  addBatchCreations(items: Array<{ path: string; className: string }>): void {
    for (const item of items) this.addCreation(item.path, item.className);
  }

  addScript(path: string, action: "created" | "written" | "patched"): void {
    const state = this.state();
    state.recentScripts = state.recentScripts.filter((item) => item.path !== path);
    state.recentScripts.push({ path, action, timestamp: Date.now() });
    if (state.recentScripts.length > MAX_RECENT_SCRIPTS) {
      state.recentScripts = state.recentScripts.slice(-MAX_RECENT_SCRIPTS);
    }
  }

  snapshot(projectId = this.current()): UIStateSnapshot {
    const state = this.projects.get(projectId) ?? emptySnapshot();
    return {
      mountedGuis: [...state.mountedGuis],
      recentCreations: [...state.recentCreations],
      recentScripts: [...state.recentScripts],
    };
  }

  get isEmpty(): boolean {
    return this.emptyFor(this.current());
  }

  private emptyFor(projectId: string): boolean {
    const state = this.projects.get(projectId);
    return !state || (state.mountedGuis.length === 0 &&
      state.recentCreations.length === 0 &&
      state.recentScripts.length === 0);
  }

  toContextBlock(projectId = this.current()): string | null {
    if (this.emptyFor(projectId)) return null;
    const state = this.state(projectId);
    const lines = [
      `<project_state project_id="${projectId.replaceAll('"', "&quot;")}">`,
    ];
    if (state.mountedGuis.length > 0) {
      lines.push("UI Trees created in this project:");
      for (const gui of state.mountedGuis) {
        lines.push(`  - ${gui.name} (${gui.instanceCount} instances) at ${gui.path}`);
      }
    }
    if (state.recentCreations.length > 0) {
      lines.push("Recent instance creations:");
      for (const creation of state.recentCreations.slice(-10)) {
        lines.push(`  - ${creation.className} at ${creation.path}`);
      }
      if (state.recentCreations.length > 10) {
        lines.push(`  ... and ${state.recentCreations.length - 10} more.`);
      }
    }
    if (state.recentScripts.length > 0) {
      lines.push("Recently modified scripts:");
      for (const script of state.recentScripts) {
        lines.push(`  - ${script.path} (${script.action})`);
      }
    }
    lines.push("</project_state>");
    return lines.join("\n");
  }

  clear(projectId = this.current()): void {
    this.projects.delete(projectId);
  }

  clearAll(): void {
    this.projects.clear();
  }
}
