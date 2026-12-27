/**
 * The GPT Image route: the ChatGPT subscription the user signed in to,
 * whichever provider is running the chat.
 *
 * When ChatGPT is the chat's own provider, its adapter makes the pictures and
 * nothing else holds the sign-in. On any other provider the desktop shell
 * hands the saved sign-in to this process (at start, and again when the user
 * connects one while a run waits) and a second adapter, used for pictures
 * only, keeps it. The sign-in is never written to disk here, never sent to the
 * app and never placed in a model's context.
 */
import { ChatGptOAuthAdapter, parseChatGptSession } from "../../providers/chatgpt.js";
import { ProviderError, type GeneratedImage, type ImageRequest, type ProviderAdapter, type ProviderAdapterConfig } from "../../providers/types.js";

/** The two things the route needs of an adapter. */
export type ImageMaker = Pick<ProviderAdapter, "canGenerateImages" | "generateImage">;

export interface ImageRouteOptions {
  /** The adapter running the chats. */
  active: ImageMaker;
  /** True when that adapter is the ChatGPT subscription itself. */
  activeIsChatGpt: boolean;
  /** True when a sign-in can arrive while this process runs (the desktop app); false in a headless run. */
  connectable: boolean;
  /** Saves a renewed sign-in back to the credential store. */
  persist?: ProviderAdapterConfig["persistOAuthSession"];
  /** Builds the pictures-only adapter from a sign-in; replaced in tests. */
  make?: (raw: string) => ImageMaker | null;
}

const CODEX_URL = "https://chatgpt.com/backend-api/codex";

export class ImageRoute {
  private side: ImageMaker | null = null;

  constructor(private readonly options: ImageRouteOptions) {}

  /** The chats' own provider makes pictures: a ChatGPT subscription that is signed in. */
  get native(): boolean {
    return this.options.activeIsChatGpt && this.options.active.canGenerateImages?.() === true;
  }

  /** A picture can be made now. */
  ready(): boolean {
    return this.native || this.side?.canGenerateImages?.() === true;
  }

  /**
   * The user can be asked to connect ChatGPT while a run waits. Never on
   * ChatGPT itself: there the sign-in is the chat's own, and replacing it
   * restarts the backend under the run.
   */
  get connectable(): boolean {
    return this.options.connectable && !this.options.activeIsChatGpt;
  }

  /** The desktop shell handed over the saved ChatGPT sign-in, or took it away (null). */
  setSession(raw: string | null): void {
    // On ChatGPT the chat's adapter holds and renews the sign-in; a second holder would renew it underneath.
    if (this.options.activeIsChatGpt) return;
    this.side = raw ? (this.options.make ?? ((value: string) => this.makeSide(value)))(raw) : null;
  }

  async generate(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImage> {
    const maker = this.native ? this.options.active : this.side;
    if (!maker?.generateImage || maker.canGenerateImages?.() !== true) {
      throw new ProviderError({ provider: "chatgpt", code: "images_unavailable", retryable: false, message: "No ChatGPT subscription is connected, so no picture can be made." });
    }
    try {
      return await maker.generateImage(request, signal);
    } catch (error) {
      // A sign-in that can no longer be renewed is no sign-in: the next call asks the user to connect again.
      if (maker === this.side && error instanceof ProviderError && error.code === "oauth_expired") this.side = null;
      throw error;
    }
  }

  private makeSide(raw: string): ImageMaker | null {
    const session = parseChatGptSession(raw);
    if (!session) return null;
    return new ChatGptOAuthAdapter({ apiKey: "", baseUrl: CODEX_URL, displayName: "Codex", oauthSession: session, persistOAuthSession: this.options.persist });
  }
}
