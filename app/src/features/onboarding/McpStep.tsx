/**
 * Step 3 of setup (optional): connect Roblox Studio's built-in MCP server so
 * Wright can use Roblox's mesh, material and animation generators. Wright
 * cannot flip the switch in Studio itself, so this page shows a clickable
 * screenshot slideshow of the Studio steps and checks whether Studio's server
 * reaches the connected place.
 */
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { AlertCircle, Blocks, Box, Check, ChevronLeft, ChevronRight, Layers, LoaderCircle, Sparkles } from "lucide-react";
import { openStudio } from "@/bridge/studioApp";
import { useConnectionStore } from "@/state/connectionStore";
import { useOnboardingStore, useSetupProgress } from "@/state/onboardingStore";
import { studioMcpKey, useStudioMcpStore } from "@/state/studioMcpStore";
import { useThreadsStore } from "@/state/threadsStore";
import { connectedPlaceName } from "@/features/shell/sidebarModel";
import { mcpPage, nextStep } from "./onboardingModel";
import { WizardPage, type WizardAction, type WizardNote } from "./WizardPage";

const GENERATOR_USES = [
  { icon: Box, text: "3D meshes generated directly into your place" },
  { icon: Layers, text: "Custom PBR materials applied to parts" },
  { icon: Sparkles, text: "Character animations generated in Studio" },
];

interface GuideSlide {
  src: string;
  alt: string;
  fit: "contain" | "cover-top";
  width: number;
  height: number;
  caption: ReactNode;
  overlay: ReactNode;
}

/** Crisp vector callout overlays locked to each screenshot's native pixel coordinates. */
function SlideOneCallout() {
  return (
    <svg className="ob-slide-overlay" viewBox="0 0 412 128" aria-hidden="true">
      <defs>
        <filter id="ob-callout-shadow-1" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="1" stdDeviation="2" floodColor="#000" floodOpacity="0.65" />
        </filter>
      </defs>
      <g filter="url(#ob-callout-shadow-1)">
        <rect
          className="ob-callout-ring"
          x="335"
          y="96"
          width="72"
          height="24"
          rx="6"
          fill="rgba(251, 191, 36, 0.14)"
          stroke="#fbbf24"
          strokeWidth="2"
        />
        <g className="ob-callout-nudge">
          <rect x="200" y="97" width="68" height="22" rx="11" fill="#18191e" stroke="#fbbf24" strokeWidth="1.5" />
          <text x="234" y="111.5" textAnchor="middle" fill="#fde68a" fontSize="11" fontWeight="600" fontFamily="system-ui, sans-serif">
            Click here
          </text>
          <path
            d="M 274 108 L 328 108"
            fill="none"
            stroke="#fbbf24"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M 321 102.5 L 330 108 L 321 113.5"
            fill="none"
            stroke="#fbbf24"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      </g>
    </svg>
  );
}

function SlideTwoCallout() {
  return (
    <svg className="ob-slide-overlay" viewBox="0 0 720 508" aria-hidden="true">
      <defs>
        <filter id="ob-callout-shadow-2" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="#000" floodOpacity="0.65" />
        </filter>
      </defs>
      <g filter="url(#ob-callout-shadow-2)">
        <rect
          x="10"
          y="120"
          width="96"
          height="36"
          rx="8"
          fill="rgba(251, 191, 36, 0.08)"
          stroke="#fbbf24"
          strokeWidth="2.2"
          strokeDasharray="6 4"
        />
        <rect
          className="ob-callout-ring"
          x="640"
          y="103"
          width="46"
          height="34"
          rx="17"
          fill="rgba(251, 191, 36, 0.14)"
          stroke="#fbbf24"
          strokeWidth="3"
        />
        <g className="ob-callout-nudge">
          <rect x="470" y="104" width="96" height="32" rx="16" fill="#18191e" stroke="#fbbf24" strokeWidth="2.2" />
          <text x="518" y="125" textAnchor="middle" fill="#fde68a" fontSize="16" fontWeight="600" fontFamily="system-ui, sans-serif">
            Turn on
          </text>
          <path
            d="M 574 120 L 630 120"
            fill="none"
            stroke="#fbbf24"
            strokeWidth="3.5"
            strokeLinecap="round"
          />
          <path
            d="M 620 112 L 633 120 L 620 128"
            fill="none"
            stroke="#fbbf24"
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      </g>
    </svg>
  );
}

function SlideThreeCallout() {
  return (
    <svg className="ob-slide-overlay" viewBox="0 0 720 508" aria-hidden="true">
      <defs>
        <filter id="ob-callout-shadow-3" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="#000" floodOpacity="0.65" />
        </filter>
      </defs>
      <g filter="url(#ob-callout-shadow-3)">
        <rect
          x="640"
          y="103"
          width="46"
          height="34"
          rx="17"
          fill="rgba(74, 222, 128, 0.16)"
          stroke="#4ade80"
          strokeWidth="3"
        />
        <rect x="466" y="104" width="102" height="32" rx="16" fill="#14221a" stroke="#4ade80" strokeWidth="2.2" />
        <text x="517" y="125" textAnchor="middle" fill="#86efac" fontSize="16" fontWeight="600" fontFamily="system-ui, sans-serif">
          Enabled
        </text>
        <path
          d="M 576 120 L 630 120"
          fill="none"
          stroke="#4ade80"
          strokeWidth="3.5"
          strokeLinecap="round"
        />
        <path
          d="M 620 112 L 633 120 L 620 128"
          fill="none"
          stroke="#4ade80"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}

export function McpStep() {
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const connection = useConnectionStore((state) => state.connection);
  const projects = useThreadsStore((state) => state.projects);
  const go = useOnboardingStore((state) => state.go);
  const progress = useSetupProgress();
  const studioConnected = progress.studio;
  const placeLabel = connectedPlaceName(connection.info, projects);

  const key = studioMcpKey(connection);
  const storedStatus = useStudioMcpStore((state) => state.status);
  const storedKey = useStudioMcpStore((state) => state.key);
  const checking = useStudioMcpStore((state) => state.checking);
  const error = useStudioMcpStore((state) => state.error);
  const runCheck = useStudioMcpStore((state) => state.check);
  const status = storedKey === key ? storedStatus : null;

  const [slideIndex, setSlideIndex] = useState(0);
  const [opening, setOpening] = useState(false);
  const [studioError, setStudioError] = useState<string | null>(null);

  useEffect(() => {
    if (!hostAlive || !studioConnected) return;
    void runCheck(key);
  }, [hostAlive, studioConnected, key, runCheck]);

  const page = mcpPage({ hostAlive, studioConnected, placeLabel, status, checking, error });

  const focusStudio = async () => {
    setOpening(true);
    setStudioError(null);
    try {
      await openStudio();
    } catch (reason) {
      setStudioError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpening(false);
    }
  };

  const runPrimary = () => {
    setStudioError(null);
    if (page.action.kind === "continue") go(nextStep("mcp"));
    else if (page.action.kind === "studio") go("studio");
    else void runCheck(key, { force: true });
  };

  const primary: WizardAction = {
    label: page.action.label,
    busy: page.action.busy,
    disabled: page.action.disabled,
    onClick: runPrimary,
  };
  const note: WizardNote | null = studioError ? { text: studioError, tone: "fail" } : null;
  const links = (page.showOpenStudio || page.skippable) ? (
    <>
      {page.showOpenStudio && (
        <button type="button" className="ob-quiet" disabled={opening} onClick={() => void focusStudio()}>
          Go to Studio
        </button>
      )}
      {page.skippable && (
        <button type="button" className="ob-quiet" onClick={() => go(nextStep("mcp"))}>
          Skip for now
        </button>
      )}
    </>
  ) : null;

  const checkVerb = status ? "Check again" : "Check connection";
  const slides: GuideSlide[] = [
    {
      src: "/onboarding/studio-mcp-1.png",
      alt: "Bottom-right status bar of Roblox Studio showing MCP off",
      fit: "contain",
      width: 412,
      height: 128,
      caption: <>In Roblox Studio, click <strong>MCP off</strong> in the bottom-right corner.</>,
      overlay: <SlideOneCallout />,
    },
    {
      src: "/onboarding/studio-mcp-2.png",
      alt: "Assistant Settings opened to MCP Servers with Enable Studio as MCP server turned off",
      fit: "cover-top",
      width: 720,
      height: 508,
      caption: <>In <strong>MCP Servers</strong>, find <strong>Enable Studio as MCP server</strong>.</>,
      overlay: <SlideTwoCallout />,
    },
    {
      src: "/onboarding/studio-mcp-3.png",
      alt: "Assistant Settings showing Enable Studio as MCP server turned on",
      fit: "cover-top",
      width: 720,
      height: 508,
      caption: studioConnected
        ? <>Switch it <strong>on</strong>, keep your place open, then click <strong>{checkVerb}</strong>.</>
        : <>Switch it <strong>on</strong>, connect a place in Step 2, then come back to check.</>,
      overlay: <SlideThreeCallout />,
    },
  ];
  const slide = slides[slideIndex] ?? slides[0];
  const prevSlide = () => setSlideIndex((i) => Math.max(0, i - 1));
  const nextSlide = () => setSlideIndex((i) => Math.min(slides.length - 1, i + 1));
  const advanceSlide = () => setSlideIndex((i) => (i + 1) % slides.length);
  const onSlideKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      prevSlide();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      nextSlide();
    }
  };

  return (
    <WizardPage label="Connect Roblox MCP (optional)" primary={primary} note={note} links={links}>
      <div className="ob-panel-body">
        <p className="ob-lead">Generates 3D meshes, materials, and animations in Studio.</p>
        <ul className="ob-rows">
          <li className={`ob-row${page.row.done ? " is-done" : ""}${page.row.attention ? " is-attention" : ""}`}>
            <span className="ob-row-tile" aria-hidden="true"><Blocks size={15} strokeWidth={1.85} /></span>
            <span className="ob-row-copy">
              <span className="ob-row-title">Studio MCP server</span>
              <span className="ob-row-detail">{page.row.detail}</span>
            </span>
            <span className="ob-row-end" aria-hidden="true">
              {page.row.done
                ? <Check size={15} strokeWidth={2.4} />
                : checking && studioConnected
                  ? <LoaderCircle size={14} className="animate-spin" />
                  : page.row.attention
                    ? <AlertCircle size={15} strokeWidth={2} />
                    : null}
            </span>
          </li>
        </ul>
        {page.row.done ? (
          <>
            <ul className="ob-cloud-list">
              {GENERATOR_USES.map(({ icon: Icon, text }) => (
                <li key={text}>
                  <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
                  <span>{text}</span>
                </li>
              ))}
            </ul>
            <p className="ob-cloud-foot">Uses your Roblox Studio generation allowance. Wright asks before publishing animations.</p>
          </>
        ) : page.showSteps ? (
          <>
            <div
              className="ob-slides"
              role="region"
              aria-roledescription="carousel"
              aria-label="How to enable Studio MCP"
              tabIndex={0}
              onKeyDown={onSlideKeyDown}
            >
              <button
                type="button"
                className={`ob-slide-stage${slide.fit === "cover-top" ? " is-top" : ""}`}
                onClick={advanceSlide}
                aria-label={`Step ${slideIndex + 1} of ${slides.length}. Click for next step`}
              >
                <div
                  key={slide.src}
                  className="ob-slide-frame"
                  style={{ aspectRatio: `${slide.width} / ${slide.height}` }}
                >
                  <img
                    src={slide.src}
                    alt={slide.alt}
                    className="ob-slide-img"
                    draggable={false}
                  />
                  {slide.overlay}
                </div>
              </button>
              <div className="ob-slide-bar">
                <div className="ob-slide-caption">
                  <span className="ob-dir-num" aria-hidden="true">{slideIndex + 1}</span>
                  <span>{slide.caption}</span>
                </div>
                <div className="ob-slide-nav">
                  <button
                    type="button"
                    className="ob-slide-arrow"
                    aria-label="Previous step"
                    disabled={slideIndex === 0}
                    onClick={prevSlide}
                  >
                    <ChevronLeft size={14} strokeWidth={2.1} aria-hidden="true" />
                  </button>
                  <div className="ob-slide-dots" role="tablist" aria-label="Guide slides">
                    {slides.map((item, i) => (
                      <button
                        key={item.src}
                        type="button"
                        role="tab"
                        aria-selected={i === slideIndex}
                        aria-label={`Step ${i + 1} of ${slides.length}`}
                        className={`ob-slide-dot${i === slideIndex ? " is-active" : ""}`}
                        onClick={() => setSlideIndex(i)}
                      />
                    ))}
                  </div>
                  <button
                    type="button"
                    className="ob-slide-arrow"
                    aria-label="Next step"
                    disabled={slideIndex === slides.length - 1}
                    onClick={nextSlide}
                  >
                    <ChevronRight size={14} strokeWidth={2.1} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
            {page.detail && <p className="ob-text is-attention">{page.detail}</p>}
          </>
        ) : (
          <>
            {page.detail && <p className={`ob-text${page.row.attention ? " is-attention" : " is-muted"}`}>{page.detail}</p>}
            {status?.state === "other_place" && (
              <p className="ob-text is-muted">Close the other Studio window or open the matching place, then click Check again.</p>
            )}
          </>
        )}
      </div>
    </WizardPage>
  );
}
