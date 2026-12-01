import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  ArrowsLeftRight,
  CaretDoubleLeft,
  CaretDoubleRight,
  CaretLeft,
  CircleHalfTilt,
  ClosedCaptioning,
  CornersIn,
  CornersOut,
  FilmStrip,
  MusicNotes,
  Pause,
  Play,
  SignOut,
  SlidersHorizontal,
  Sparkle,
  SpeakerHigh,
  SpeakerSlash,
  SquaresFour,
  TextT,
} from '@phosphor-icons/react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { HexColorPicker } from 'react-colorful';
import { api, API_URL, errorMessage } from '../lib/api';
import { useCaptionStore, type Caption, type ChunkStyle, type WordRole, type WordStyle } from '../stores/captionStore';
import { useEditorChromeStore } from '../stores/editorChromeStore';
import { useFlagsStore } from '../stores/flagsStore';
import { useAuthStore } from '../stores/authStore';
import { PlanBadge } from '../components/AppShell';
import { AccountAvatar } from '../components/AccountAvatar';
import { ConnectGooglePhotoButton } from '../components/ConnectGooglePhotoButton';
import { joinProjectRoom, connectSocket, getSocket } from '../lib/socket';
import { PricingModal } from '../components/PricingModal';
import { resolvePlanError, type PlanErrorInfo } from '../lib/planErrors';
import { CaptionOverlay, findActiveCaption } from '../components/CaptionOverlay';
import KineticCaptionLayer from '../components/KineticCaptionLayer';
import {
  isKineticTemplate,
  KINETIC_PARAM_DEFAULTS,
  type KineticParams,
} from '../lib/kinetic/engine';
import {
  deriveDisplayCaptions,
  legacyModeToDisplay,
  type DisplayCaption,
  type DisplayMode,
} from '../lib/displayCaptions';
import {
  matchPositionPreset,
  POSITION_PRESETS,
  resolveCaptionAnchor,
  type CaptionPosition,
} from '../lib/captionPosition';
import { pickerTemplates, type UnifiedTemplate } from '../lib/templateCatalog';
import { appliedTemplateKey, styleWithTemplate } from '../lib/templateApply';
import { TemplateGallery } from '../components/TemplateGallery';
import { PremiumSelect } from '../components/PremiumSelect';
import { getAllForProject, replaceAllForProject, upsertOne } from '../lib/captionDb';
import { TimelineBlocks } from '../components/TimelineBlocks';
import { applyBlockMoves, findFreeSlot, inTimelineOrder, newCaption } from '../lib/timelineEdit';
import { captionsToSrt } from '../lib/srt';
import { deleteSource, getSourceFile, markExportDownloaded, evictOldExportsIfNeeded } from '../lib/media/localMedia';
import { CAPTION_LANGUAGE_OPTIONS, captionLanguageLabel } from '../lib/languageLabel';
import { clipClock, clipFontFactor, clipFraming, parseAspect, shiftCaptions, type ClipWindow } from '../lib/clips/clipClock';
import { finishCaptions } from '../lib/clips/api';
import { clipMedia } from '../lib/clips/clipMedia';
import { deferredIn } from '../lib/clips/clipMath';
import type { MediaProbe } from '../lib/media/probe';
import { coverObjectPosition, cropXAt } from '../lib/clips/cropTrack';
import { readFraming } from '../lib/clips/framing';
import { drawLayout } from '../lib/clips/layout';
import type { ExportFraming } from '../lib/export/protocol';
import { locateOriginal } from '../lib/media/locateSource';
import { buildExportStyle, stackedDisplayMode, type EditorStyle } from '../lib/export/styleSnapshot';
import { uploadVideoToProject } from '../lib/export/serverUpload';
import {
  authorizeDeviceExport,
  buildDeviceExportJob,
  chooseExportRoute,
  completeDeviceExport,
  describeDeviceProgress,
  DeviceExportError,
  downloadLocalFile,
  exportFileName,
  formatBytes,
  formatSeconds,
  reportDeviceExportFailure,
  saveDeviceExportRecord,
  startDeviceExport,
  type DeviceExportHandle,
  type ExportRoute,
} from '../lib/export/clientExport';

type StyleState = EditorStyle;

/** Per-caption fields the on-video size/position editor writes. */
type ChunkStyleKey = 'sizeScale' | 'offsetX' | 'offsetY' | 'behindPerson' | 'chunkStyles';
type ChunkStyleValues = Partial<Pick<Caption, ChunkStyleKey>>;
/** Values of those fields for some captions (by stable _id): one undo/redo step. */
type ChunkStyleSnapshot = Array<{ id: string; values: ChunkStyleValues }>;

function snapshotChunkStyle(captions: Caption[], ids: string[], keys: ChunkStyleKey[]): ChunkStyleSnapshot {
  const wanted = new Set(ids);
  return captions
    .filter((c) => c._id && wanted.has(c._id))
    .map((c) => ({
      id: c._id!,
      // A field that was never set restores as null (= follow the project style).
      values: Object.fromEntries(keys.map((k) => [k, c[k] ?? null])) as ChunkStyleValues,
    }));
}

/** `chunkStyles` without the given fields (entries left empty are dropped); null when none remain. */
function withoutPartFields(parts: Caption['chunkStyles'], keys: string[]): ChunkStyle[] | null {
  const out = (parts ?? [])
    .map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k))) as unknown as ChunkStyle)
    .filter((r) => Object.keys(r).some((k) => k !== 'from' && k !== 'to'));
  return out.length ? out : null;
}

/** Server-side state of the project's person matte (Project.masks). */
interface MasksState {
  status: 'none' | 'queued' | 'running' | 'done' | 'failed' | string;
  error?: string;
}

/* Display / Words controls are hidden for now (use Templates instead).
const DISPLAY_TEMPLATES: Array<{
  id: DisplayMode;
  name: string;
  tag?: string;
  desc: string;
  anim?: string;
}> = [
  { id: 'word', name: 'Word-by-Word', desc: 'One word at a time, exactly as it is spoken.' },
  {
    id: 'karaoke',
    name: 'Karaoke',
    tag: 'Popular',
    desc: 'The phrase stays on screen while the spoken word lights up.',
  },
  { id: 'phrase', name: 'Phrase', desc: 'Short groups of words shown together.' },
  { id: 'sentence', name: 'Sentence', desc: 'One full sentence until the next begins.' },
  { id: 'popOn', name: 'Pop-On', desc: 'Each caption pops in with an animation.', anim: 'pop' },
  {
    id: 'rolling',
    name: 'Rolling',
    desc: 'New captions push the previous line upward.',
    anim: 'slideUp',
  },
  { id: 'paintOn', name: 'Paint-On', desc: 'Words are revealed one after another.' },
  {
    id: 'typewriter',
    name: 'Typewriter',
    desc: 'Characters appear one by one, like typing.',
    anim: 'none',
  },
];

const PHRASE_BASED: DisplayMode[] = ['karaoke', 'phrase', 'popOn', 'rolling', 'paintOn', 'typewriter'];
*/


const ASPECT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '9:16', label: '9:16 - Reels / TikTok' },
  { value: '16:9', label: '16:9 - YouTube' },
  { value: '1:1', label: '1:1 - Square' },
  { value: '4:5', label: '4:5 - Instagram' },
  { value: '4:3', label: '4:3 - Classic' },
  { value: '21:9', label: '21:9 - Cinema' },
];

const DEFAULT_ASPECT = '9:16';

/** On-device render attempts before the export shows an error (1 automatic retry). */
const DEVICE_RENDER_ATTEMPTS = 2;

/** Preview canvas ratio — matches export. */
function resolvePreviewAspect(
  aspect: string,
  videoDims: { w: number; h: number } | null,
): number | null {
  const src = videoDims && videoDims.h > 0 ? videoDims.w / videoDims.h : null;
  const raw = aspect && aspect !== 'original' ? aspect : DEFAULT_ASPECT;
  const [w, h] = raw.split(':').map(Number);
  if (w > 0 && h > 0) return w / h;
  return src ?? 9 / 16;
}

/** Prefer server display size when the browser reports a swapped orientation. */
function preferDisplayDims(
  html: { w: number; h: number },
  saved: { w: number; h: number } | null,
): { w: number; h: number } {
  if (!saved || !(saved.w > 0 && saved.h > 0)) return html;
  const htmlPortrait = html.w < html.h;
  const savedPortrait = saved.w < saved.h;
  if (htmlPortrait !== savedPortrait) return saved;
  return html;
}

const FONT_GROUPS: Array<{ label: string; fonts: string[] }> = [
  {
    label: 'Modern Sans',
    fonts: [
      'Montserrat',
      'Poppins',
      'Inter',
      'Roboto',
      'Open Sans',
      'Lato',
      'Raleway',
      'Nunito',
      'Rubik',
      'Kanit',
      'Barlow',
      'Manrope',
      'Work Sans',
      'DM Sans',
      'Outfit',
      'Sora',
      'Exo 2',
      'Josefin Sans',
      'Quicksand',
      'Comfortaa',
      'Fredoka',
      'Baloo 2',
    ],
  },
  {
    label: 'Bold & Impact',
    fonts: [
      'Oswald',
      'Bebas Neue',
      'Anton',
      'Archivo Black',
      'Archivo',
      'Rajdhani',
      'Teko',
      'Staatliches',
      'Fjalla One',
      'Saira Condensed',
      'Barlow Condensed',
      'Russo One',
      'Righteous',
      'Alfa Slab One',
      'Concert One',
      'Secular One',
      'Passion One',
      'Titan One',
      'Bangers',
      'Bungee',
      'Luckiest Guy',
      'Orbitron',
    ],
  },
  {
    label: 'Serif & Elegant',
    fonts: [
      'Playfair Display',
      'Merriweather',
      'Lora',
      'PT Serif',
      'Crimson Text',
      'Cinzel',
      'Cormorant Garamond',
      'Abril Fatface',
    ],
  },
  {
    label: 'Script & Handwriting',
    fonts: [
      'Lobster',
      'Pacifico',
      'Dancing Script',
      'Caveat',
      'Permanent Marker',
      'Shadows Into Light',
      'Amatic SC',
    ],
  },
  {
    label: 'Urdu & Arabic',
    fonts: ['Noto Nastaliq Urdu', 'Noto Sans Arabic', 'Cairo', 'Tajawal', 'Amiri'],
  },
];

type PanelId =
  | 'media'
  | 'text'
  | 'captions'
  | 'templates'
  | 'audio'
  | 'transitions'
  | 'filters'
  | 'settings';

const RAIL_ITEMS: Array<{ id: PanelId; label: string }> = [
  //{ id: 'media', label: 'Media' },
  { id: 'text', label: 'Text' },
  { id: 'templates', label: 'Templates' },
  { id: 'captions', label: 'Captions' },
  //{ id: 'audio', label: 'Audio' },
 // { id: 'transitions', label: 'Transitions' },
 // { id: 'filters', label: 'Filters' },
  //{ id: 'settings', label: 'Settings' },
];

function RailIcon({ id }: { id: PanelId }) {
  const common = { size: 20, 'aria-hidden': true } as const;
  switch (id) {
    case 'media':
      return <FilmStrip {...common} />;
    case 'text':
      return <TextT {...common} />;
    case 'captions':
      return <ClosedCaptioning {...common} />;
    case 'templates':
      return <SquaresFour {...common} />;
    case 'audio':
      return <MusicNotes {...common} />;
    case 'transitions':
      return <ArrowsLeftRight {...common} />;
    case 'filters':
      return <CircleHalfTilt {...common} />;
    case 'settings':
      return <SlidersHorizontal {...common} />;
  }
}

/** Swatches for the caption highlight color (Text panel). */
const HIGHLIGHT_SWATCHES = ['#FFC43D', '#8FE649', '#FFFFFF', '#5ED2FF', '#FF5FA2', '#89E900'];

const STAGE_LABELS: Record<string, string> = {
  extracting: 'Extracting Audio',
  splitting: 'Preparing Audio',
  vad: 'Detecting Speech',
  transcribing: 'Transcribing',
  merging: 'Merging Results',
  translating: 'Generating Captions',
  ready: 'Finishing Up',
};

const STAGE_FLAVORS: Record<string, string[]> = {
  extracting: ['Pulling the audio from your video…', 'Warming up the engines…'],
  splitting: ['Slicing audio into chunks…', 'Getting everything ready…'],
  vad: ['Listening for speech…', 'Skipping the silence…'],
  transcribing: [
    'Transcribing every word…',
    'Catching every syllable…',
    'Timing words to the beat…',
  ],
  merging: ['Stitching results together…', 'Cleaning up the transcript…'],
  translating: [
    'Generating captions…',
    'Enhancing styles…',
    'Picking hero & support words…',
    'Polishing the layout…',
  ],
  ready: ['Almost there…'],
};

/** Inline processing state shown on the video stage while the pipeline runs. */
function ProcessingOverlay({
  stage,
}: {
  stage: { current: string; percent: number; message?: string };
}) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 2200);
    return () => window.clearInterval(t);
  }, []);
  const flavors = STAGE_FLAVORS[stage.current] || ['Working on it…'];
  const flavor = flavors[tick % flavors.length];
  return (
    <div className="processing-overlay">
      <div className="processing-spinner" />
      <div className="processing-title">{STAGE_LABELS[stage.current] || 'Processing'}</div>
      <div className="processing-flavor" key={flavor}>
        {flavor}
      </div>
      <div className="processing-bar">
        <div style={{ width: `${Math.min(100, Math.max(4, stage.percent))}%` }} />
      </div>
      {stage.message && <div className="processing-msg">{stage.message}</div>}
    </div>
  );
}

function formatClock(seconds: number) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

export function EditorPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [accountMenuPos, setAccountMenuPos] = useState<{ left: number; bottom: number } | null>(null);
  const accountBtnRef = useRef<HTMLButtonElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!accountMenuOpen) return;
    const rect = accountBtnRef.current?.getBoundingClientRect();
    if (rect) setAccountMenuPos({ left: rect.right + 8, bottom: window.innerHeight - rect.bottom });
    function onDocClick(e: MouseEvent) {
      const target = e.target as Node;
      if (accountMenuRef.current?.contains(target) || accountBtnRef.current?.contains(target)) return;
      setAccountMenuOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [accountMenuOpen]);
  const videoRef = useRef<HTMLVideoElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  /** Horizontal scroll container of the timeline. */
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const captions = useCaptionStore((s) => s.captions);
  const setCaptions = useCaptionStore((s) => s.setCaptions);
  const pipelineStage = useCaptionStore((s) => s.stage);
  const setPipelineStage = useCaptionStore((s) => s.setStage);
  const receivePartialChunk = useCaptionStore((s) => s.receivePartialChunk);
  const beginGeneration = useCaptionStore((s) => s.beginGeneration);
  const setComplete = useCaptionStore((s) => s.setComplete);
  /** True while the initial transcription pipeline runs — shows the inline overlay. */
  const [processing, setProcessing] = useState(false);
  const [style, setStyle] = useState<StyleState>({
    template: 'classic',
    fontFamily: 'Montserrat',
    fontSize: 48,
    fontWeight: 700,
    color: '#FFFFFF',
    backgroundColor: 'rgba(0,0,0,0)',
    highlightColor: '#FFC43D',
    activeFill: 'transparent',
    textTransform: 'none',
    position: 'center',
    offsetY: POSITION_PRESETS.center.offsetY,
    offsetX: POSITION_PRESETS.center.offsetX,
    animation: 'fade',
    aspectRatio: DEFAULT_ASPECT,
    displayMode: 'karaoke',
    displayWords: 5,
  });
  /**
   * Index of the caption at the playhead, for the phrase-list highlight,
   * auto-scroll and timeline active block. Updated by the rAF loop only when
   * the active caption actually changes (low frequency), so the big page tree
   * never re-renders per frame. The high-frequency caption/word reveal lives
   * inside <CaptionOverlay/>, which runs its own rAF loop.
   */
  const [activeIndex, setActiveIndex] = useState(-1);
  const [duration, setDuration] = useState(0);
  const [projectName, setProjectName] = useState('Project');
  const [outputLanguage, setOutputLanguage] = useState('keep_original');
  /** Spoken language as chosen at upload, and as detected by transcription. */
  const spokenLanguageRef = useRef<{ chosen?: string; detected?: string }>({});
  /** File name of the video just downloaded from the export modal. */
  const [savedAs, setSavedAs] = useState('');
  const [busy, setBusy] = useState('');
  const [rebuildPercent, setRebuildPercent] = useState(0);
  const [error, setError] = useState('');
  const [hasFailedChunks, setHasFailedChunks] = useState(false);
  /** The server still has this video's transcript, so the captions can be
   *  rebuilt from it without transcribing (and paying for) it again. */
  const [canRestoreCaptions, setCanRestoreCaptions] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [showHlPicker, setShowHlPicker] = useState(false);
  const [panel, setPanel] = useState<PanelId>('templates');
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** Word index currently being edited in the selected caption, or null. */
  const [selectedWordIdx, setSelectedWordIdx] = useState<number | null>(null);
  /** Caption whose text is being edited inline in the Phrases list, or null. */
  const [phraseEditingId, setPhraseEditingId] = useState<string | null>(null);
  /** Custom color picker toggle inside the Phrases word tools. */
  const [phrasePickerOpen, setPhrasePickerOpen] = useState(false);
  useEffect(() => setPhrasePickerOpen(false), [selectedId, selectedWordIdx]);
  /** Native display size of the uploaded video (server + loadedmetadata). */
  const [videoDims, setVideoDims] = useState<{ w: number; h: number } | null>(null);
  /** Last server-stored display size — wins if HTML videoWidth/Height are rotated wrong. */
  const savedVideoDims = useRef<{ w: number; h: number } | null>(null);
  /** Preview canvas size fitted to the stage at the chosen aspect ratio. */
  const [wrapSize, setWrapSize] = useState<{ w: number; h: number } | null>(null);
  /**
   * Object-fit content box inside video-wrap. Captions mount here so type
   * never sizes to pillarbox bars when the outer stage is still wide.
   */
  const [contentBox, setContentBox] = useState<{
    left: number;
    top: number;
    w: number;
    h: number;
  } | null>(null);
  const stageCanvasRef = useRef<HTMLDivElement>(null);
  const captionLayerRef = useRef<HTMLDivElement>(null);
  /** Prevent duplicate auto-starts if a legacy uploaded project is opened in
   * development StrictMode before its status changes to processing. */
  const initialTranscriptionStarted = useRef(false);
  const [showExport, setShowExport] = useState(false);
  /** Text-behind-person matte status, mirrored from the server via socket. */
  const [masks, setMasks] = useState<MasksState>({ status: 'none' });
  const [masksPercent, setMasksPercent] = useState(0);
  /** Seconds left on the person matte, estimated from observed progress. */
  const [matteEtaSec, setMatteEtaSec] = useState<number | null>(null);
  const matteStartRef = useRef<{ at: number; percent: number } | null>(null);
  const flags = useFlagsStore((s) => s.flags);
  const loadFlags = useFlagsStore((s) => s.load);
  /** Picker cards in the order the admin set (Admin → Templates). */
  const templateLayout = useFlagsStore((s) => s.templateLayout);
  const templateCards = useMemo(() => pickerTemplates(templateLayout), [templateLayout]);
  useEffect(() => {
    void loadFlags();
  }, [loadFlags]);
  const [exportQuality, setExportQuality] = useState<'720p' | '1080p' | '2K' | '4K'>('1080p');
  useEffect(() => {
    if (exportQuality === '4K' && !flags.export4kEnabled) setExportQuality('2K');
  }, [flags.export4kEnabled, exportQuality]);
  const [exportFormat, setExportFormat] = useState<'mp4' | 'webm'>('mp4');
  const [exportFrameRate, setExportFrameRate] = useState<'fast' | 'original'>('fast');
  const [exportStatus, setExportStatus] = useState<'idle' | 'rendering' | 'done' | 'error'>('idle');
  const [exportPercent, setExportPercent] = useState(0);
  const [exportError, setExportError] = useState('');
  /** Export succeeded, but a requested effect could not be applied. */
  const [exportWarning, setExportWarning] = useState('');
  const [exportPlanError, setExportPlanError] = useState<PlanErrorInfo | null>(null);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  /** Where the current/last render ran — shown in the modal so it is never a mystery. */
  const [exportWhere, setExportWhere] = useState<'device' | 'server' | null>(null);
  const exportWhereRef = useRef(exportWhere);
  exportWhereRef.current = exportWhere;
  /** Stage + ETA line for an on-device render. */
  const [exportDetail, setExportDetail] = useState('');
  /** The finished on-device render — downloaded from this device's storage, not the server. */
  const [deviceResult, setDeviceResult] = useState<{
    id: string;
    opfsPath: string;
    fileName: string;
    renderMs: number;
    sizeBytes: number;
  } | null>(null);
  const deviceExportRef = useRef<DeviceExportHandle | null>(null);
  /** Aborts caption-layout measuring before an on-device render starts. */
  const prepareAbortRef = useRef<AbortController | null>(null);
  /** The server still holds the uploaded source, so a server render is possible. */
  const serverHasSourceRef = useRef(false);
  /** Uploading the video before a cloud render (route.uploadFirst) — Cancel aborts it. */
  const attachUploadRef = useRef<AbortController | null>(null);
  /** Audio-only project with no copy on this device: what the original file looked like. */
  const [missingSource, setMissingSource] = useState<{ size: number; durations: number[] } | null>(null);
  /**
   * A clip opened in the editor ("Open in editor" on Clips): its own project,
   * with copied captions and the clip's video cut on the device. It is edited,
   * never transcribed or regenerated.
   */
  const [clipProject, setClipProject] = useState<{
    sourceId: string;
    sourceName: string;
    clipId: string;
    /** The crop (cover / contain), or the clip's framing layout drawn on a canvas over the video. */
    framing: ExportFraming;
  } | null>(null);
  const layoutCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isClipProjectRef = useRef(false);
  /** A New Clips video (kind 'clips'): its video stays on this device — it is never uploaded for a server render. */
  const isClipsVideoRef = useRef(false);
  /**
   * A clip project has no video of its own: it plays the original between the
   * clip's in and out points (clipClock), cropped live, and the export trims
   * and crops. `videoRef` is the clip-clocked view; this is the real element.
   */
  const realVideoRef = useRef<HTMLVideoElement | null>(null);
  const clipWindowRef = useRef<ClipWindow | null>(null);
  /** Which project's video plays: this one's, or (a clip project) its original's. */
  const [mediaProjectId, setMediaProjectId] = useState<string | null>(null);
  /**
   * A clip project whose original came from a pasted link plays the clip's own
   * part of it (fetched if this device doesn't have it): the clip window and
   * the export trim are on that part's timeline, `offset` seconds in.
   */
  const [clipPart, setClipPart] = useState<
    | { status: 'loading'; percent: number }
    | { status: 'error'; error: string }
    | { status: 'ready'; file: File; probe: MediaProbe | null; offset: number }
    | null
  >(null);
  const clipPartArgs = useRef<{ sourceId: string; clipId: string; win: ClipWindow } | null>(null);
  const clipPartStop = useRef<AbortController | null>(null);
  useEffect(() => () => clipPartStop.current?.abort(), []);
  const loadClipPart = useCallback(async () => {
    const args = clipPartArgs.current;
    if (!args) return;
    clipPartStop.current?.abort();
    const stop = new AbortController();
    clipPartStop.current = stop;
    setClipPart({ status: 'loading', percent: 0 });
    try {
      const media = await clipMedia(args.sourceId, { _id: args.clipId, ...args.win }, {
        imported: true,
        signal: stop.signal,
        onProgress: (percent) => !stop.signal.aborted && setClipPart({ status: 'loading', percent }),
      });
      if (stop.signal.aborted) return;
      if (!media) throw new Error('This clip’s part of the video isn’t available.');
      const shifted = { start: args.win.start - media.offset, end: args.win.end - media.offset };
      clipWindowRef.current = shifted;
      if (realVideoRef.current) videoRef.current = clipClock(realVideoRef.current, shifted);
      setClipPart({ status: 'ready', file: media.file, probe: media.probe, offset: media.offset });
      setMediaProjectId(args.sourceId);
    } catch (err) {
      if (!stop.signal.aborted) setClipPart({ status: 'error', error: errorMessage(err, 'This clip’s part of the video couldn’t be fetched — try again.') });
    }
  }, []);
  // A crop or a layout fills the frame: captions cover the whole frame, as in the export.
  const clipCover = clipProject?.framing.mode === 'cover' || clipProject?.framing.mode === 'layout';
  const [locateBusy, setLocateBusy] = useState(false);
  const [locateError, setLocateError] = useState('');
  /** Bumped once the original is located, so AuthenticatedVideo re-reads the local copy. */
  const [videoSourceKey, setVideoSourceKey] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  /** Fullscreen state: 'native' = the browser's Fullscreen API, 'page' = our
   *  fixed full-window view (iPhone Safari can't fullscreen a page element). */
  const [fullscreen, setFullscreen] = useState<'native' | 'page' | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoWrapRef = useRef<HTMLDivElement>(null);
  // Time-readouts driven by direct DOM writes from the rAF loop (no re-render).
  const scrubberRef = useRef<HTMLInputElement>(null);
  const scrubberHeld = useRef(false);
  const clockRef = useRef<HTMLSpanElement>(null);
  const playheadRulerRef = useRef<HTMLDivElement>(null);
  const playheadTrackRef = useRef<HTMLDivElement>(null);
  /** Debounce timer for persisting per-word style edits. */
  const wordStyleSaveTimer = useRef<number | undefined>(undefined);
  /** Debounce timer for persisting the Blockbuster knobs (sliders fire per pixel). */
  const kineticSaveTimer = useRef<number | undefined>(undefined);
  // Mirror of `style` for pointer-up persistence (avoids stale closure values).
  const styleRef = useRef(style);
  styleRef.current = style;
  /** Style saves go out one after another (commitDisplayStyle), so the server ends on the last change. */
  const styleSaves = useRef<Promise<unknown>>(Promise.resolve());
  const showExportRef = useRef(showExport);
  showExportRef.current = showExport;

  // Export progress over websockets (only while the export panel is open —
  // closing the panel resets UI and ignores late progress events).
  useEffect(() => {
    const s = getSocket();
    const onProgress = (data: { percent: number }) => {
      if (!showExportRef.current || exportWhereRef.current === 'device') return;
      setExportStatus('rendering');
      setExportPercent(data.percent);
    };
    const onDone = () => {
      // The server releases its copy of the source after any export.
      serverHasSourceRef.current = false;
      if (!showExportRef.current || exportWhereRef.current === 'device') return;
      setExportStatus('done');
      setExportPercent(100);
    };
    const onError = (data: { message?: string }) => {
      if (!showExportRef.current || exportWhereRef.current === 'device') return;
      setExportStatus('error');
      setExportError(data.message || 'Export failed');
    };
    const onCancelled = () => {
      if (exportWhereRef.current === 'device') return;
      setExportStatus('idle');
      setExportPercent(0);
      setExportError('');
    };
    // The export ran, but something the user asked for could not be honoured
    // (today: text behind person on a server with no segmentation service).
    // Not an error — the file is fine — so it must not look like one.
    const onWarning = (data: { message?: string }) => {
      if (!showExportRef.current || !data?.message) return;
      setExportWarning(data.message);
    };
    s.on('export:progress', onProgress);
    s.on('export:done', onDone);
    s.on('export:error', onError);
    s.on('export:cancelled', onCancelled);
    s.on('export:warning', onWarning);
    return () => {
      s.off('export:progress', onProgress);
      s.off('export:done', onDone);
      s.off('export:error', onError);
      s.off('export:cancelled', onCancelled);
      s.off('export:warning', onWarning);
    };
  }, []);

  // Leaving the editor mid-render stops the on-device export (its worker would
  // otherwise keep the GPU busy for a result nobody can collect).
  useEffect(
    () => () => {
      prepareAbortRef.current?.abort();
      deviceExportRef.current?.cancel();
      attachUploadRef.current?.abort();
    },
    [],
  );

  // Land on the first caption so the overlay is visible (not silence / ended).
  const didSeekToCaption = useRef(false);
  useEffect(() => {
    didSeekToCaption.current = false;
  }, [id]);

  /** Pull final captions — status/duration/stage still come from the server,
   *  but captions themselves are local now (no Mongo Caption collection).
   *  `opts.captions`, when given, is the payload the caller already has
   *  fresh from a `captions:complete` socket event — use it directly instead
   *  of re-reading IndexedDB right after writing it. */
  const reloadFinalCaptions = useCallback(
    async (opts?: { fromComplete?: boolean; captions?: Caption[] }) => {
      if (!id) return;
      try {
        const r = await api.get(`/projects/${id}`);
        const status = r.data.project?.status as string | undefined;
        if (r.data.project?.video?.duration) setDuration(r.data.project.video.duration);
        if (r.data.project?.stage) setPipelineStage(r.data.project.stage);

        const done = ['ready', 'done', 'partial_error', 'error'].includes(status || '');
        if (done || opts?.fromComplete) {
          let caps = opts?.captions ?? (await getAllForProject(id));
          // Only a caller that already holds fresh captions (the socket event)
          // skips this; the polling safety net passes fromComplete too.
          if (done && !opts?.captions && caps.length === 0 && status !== 'error') {
            // Terminal server status but nothing found locally — this browser
            // missed the one-shot captions:complete socket event (or this is a
            // different browser than the one that generated them). Try the
            // server's caption copy, kept for 30 days or until the project's
            // last video is deleted.
            try {
              const fallback = await api.get(`/projects/${id}/captions-cache`);
              const fallbackCaps = (fallback.data?.captions || []) as Caption[];
              if (fallbackCaps.length) {
                await replaceAllForProject(id, fallbackCaps);
                caps = fallbackCaps;
              }
            } catch {
              /* fall through to the "no captions" error below */
            }
          }
          if (deferredIn(caps, 'all')) {
            // A New Clips video translated (and picked hero words for) only its
            // clips; the full video needs the rest — done once, on the server.
            setBusy('rebuild');
            try {
              caps = await finishCaptions(id, 'all');
              await replaceAllForProject(id, caps);
            } catch {
              setError('Some captions aren’t translated yet — reopen the video to try again.');
            }
          }
          setCaptions(caps);
          setComplete(caps.length, caps.length === 0);
          setBusy('');
          setRebuildPercent(0);
          setProcessing(false);
          const transcriptWords = (r.data.project?.transcription?.words?.length as number | undefined) ?? 0;
          setCanRestoreCaptions(caps.length === 0 && transcriptWords > 0 && !isClipProjectRef.current);
          if (status === 'partial_error' && r.data.project?.errorMessage) {
            setError(r.data.project.errorMessage);
            setHasFailedChunks(true);
          } else if (done && caps.length === 0 && status !== 'error') {
            // The transcript is the expensive part; if the server still has it,
            // the captions come back from it for free.
            setError(
              transcriptWords > 0
                ? 'The captions for this video are not on this device. Restore them from the saved transcript.'
                : 'No captions found - click Regenerate to create them again.',
            );
            setHasFailedChunks(false);
          } else {
            setHasFailedChunks(false);
          }
          const first = caps[0]?.start;
          if (typeof first === 'number' && videoRef.current) {
            videoRef.current.currentTime = Math.max(0, first + 0.05);
            didSeekToCaption.current = true;
          }
        } else if (['processing', 'transcribing', 'translating', 'uploaded'].includes(status || '')) {
          setProcessing(status !== 'uploaded');
        }
      } catch (err) {
        // Previously unguarded — a throw here (IndexedDB unavailable/quota
        // error, a 404 for a stale/foreign project id, a network blip) left
        // the editor silently stuck on blank/default state or, when called
        // from the polling safety-net below, left ProcessingOverlay spinning
        // forever with only a console-level unhandled rejection as any trace.
        console.error('reloadFinalCaptions failed', err);
        setError('Failed to load captions - try refreshing the page.');
        setBusy('');
        setRebuildPercent(0);
        setProcessing(false);
      }
    },
    [id, setCaptions, setComplete, setPipelineStage],
  );

  // Caption rebuild runs in the background on the server; listen for its
  // progress and completion so Generate works even for long conversions.
  useEffect(() => {
    if (!id) return;
    const s = getSocket();
    const onTranslate = (data: { percent?: number }) => {
      setBusy('rebuild');
      if (typeof data.percent === 'number') setRebuildPercent(data.percent);
    };
    const onComplete = (data: { captions?: Caption[] }) => {
      // The full caption set now arrives IN the socket event itself (no more
      // Mongo Caption collection to re-fetch via REST) — persist it locally
      // first, then reload from that. Still retry the status/duration GET
      // inside reloadFinalCaptions against a transient network/dev-server blip.
      void (async () => {
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            if (data.captions) await replaceAllForProject(id, data.captions);
            await reloadFinalCaptions({ fromComplete: true, captions: data.captions });
            return;
          } catch (err) {
            console.error('reloadFinalCaptions failed after captions:complete', {
              attempt,
              err,
            });
            if (attempt < 3) await new Promise((r) => setTimeout(r, 800 * attempt));
          }
        }
        setError('Captions finished but failed to load - refresh the page');
        setBusy('');
        setProcessing(false);
      })();
    };
    const onProjError = (data: { message?: string }) => {
      setError(data.message || 'Caption generation failed');
      setBusy('');
      setRebuildPercent(0);
      setProcessing(false);
    };
    const onStage = (p: { current: string; percent: number; message?: string }) => {
      setPipelineStage(p);
      setProcessing(p.current !== 'ready');
    };
    const onPartial = (p: { chunkIndex: number; captions: Caption[] }) =>
      receivePartialChunk(p.chunkIndex, p.captions);
    // Sources the browser can't decode natively (HEVC phone recordings, most
    // commonly) start out serving the original file — audio plays, no frame
    // — while the server transcodes a browser-safe copy in the background.
    // Once that lands, reload the <video> element so it picks up the copy
    // without the user needing to refresh the page.
    const onPreviewReady = () => {
      const v = videoRef.current;
      if (!v) return;
      const resumeAt = v.currentTime;
      const wasPlaying = !v.paused;
      const onLoadedMeta = () => {
        v.currentTime = resumeAt;
        if (wasPlaying) void v.play().catch(() => undefined);
        v.removeEventListener('loadedmetadata', onLoadedMeta);
      };
      v.addEventListener('loadedmetadata', onLoadedMeta);
      v.load();
    };
    // Text-behind-person matte progress (segmentation.service.ts).
    const onMasksProgress = (p: { percent?: number }) => {
      setMasks((m) => ({ ...m, status: 'running', error: undefined }));
      if (typeof p.percent !== 'number') return;
      setMasksPercent(p.percent);
      // Remember when this render actually began so the panel can say how much
      // longer, not just how far along. Anchored on the first progress event
      // rather than the enqueue, because queue time is not render time.
      if (p.percent > 0 && matteStartRef.current === null) {
        matteStartRef.current = { at: Date.now(), percent: p.percent };
      }
      const s = matteStartRef.current;
      if (s && p.percent > s.percent) {
        const elapsed = Date.now() - s.at;
        const done = p.percent - s.percent;
        setMatteEtaSec(Math.round((elapsed / done) * (100 - p.percent) / 1000));
      }
    };
    const onMasksDone = () => {
      setMasks({ status: 'done' });
      setMasksPercent(100);
      matteStartRef.current = null;
      setMatteEtaSec(null);
    };
    const onMasksError = (p: { message?: string }) =>
      setMasks({ status: 'failed', error: p.message || 'Person matte failed' });
    s.on('translation:progress', onTranslate);
    s.on('captions:complete', onComplete);
    s.on('project:error', onProjError);
    s.on('stage:update', onStage);
    s.on('captions:partial', onPartial);
    s.on('video:preview-ready', onPreviewReady);
    s.on('masks:progress', onMasksProgress);
    s.on('masks:done', onMasksDone);
    s.on('masks:error', onMasksError);
    return () => {
      s.off('translation:progress', onTranslate);
      s.off('captions:complete', onComplete);
      s.off('project:error', onProjError);
      s.off('stage:update', onStage);
      s.off('captions:partial', onPartial);
      s.off('video:preview-ready', onPreviewReady);
      s.off('masks:progress', onMasksProgress);
      s.off('masks:done', onMasksDone);
      s.off('masks:error', onMasksError);
    };
  }, [id, receivePartialChunk, reloadFinalCaptions, setPipelineStage]);

  // Safety net: if a socket event is missed, poll until the project is ready
  // so chunked generation always lands the full caption set.
  useEffect(() => {
    if (!id || (!processing && busy !== 'rebuild')) return;
    let cancelled = false;
    const tick = () => {
      void api
        .get(`/projects/${id}`)
        .then((r) => {
          if (cancelled) return;
          const status = r.data.project?.status as string;
          if (['ready', 'done', 'partial_error'].includes(status)) {
            void reloadFinalCaptions({ fromComplete: true });
          } else if (status === 'error') {
            setError(r.data.project?.errorMessage || 'Caption generation failed');
            setBusy('');
            setProcessing(false);
          } else if (r.data.project?.stage) {
            setPipelineStage(r.data.project.stage);
          }
        })
        .catch(() => undefined);
    };
    const t = window.setInterval(tick, 2500);
    tick();
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, [id, processing, busy, reloadFinalCaptions, setPipelineStage]);

  // Safety net for the video-preview swap: 'video:preview-ready' (above)
  // covers the normal case, but a socket event can be missed (fired before
  // the client finished joining the project room, a brief reconnect, etc).
  // videoWidth stays 0 for as long as the browser hasn't decoded a single
  // frame — an unrecognized codec (HEVC) or a not-yet-ready preview both look
  // like that, so periodically nudge a reload until one actually paints.
  // First attempt waits 15s so a normal, merely-slow-to-buffer load isn't
  // interrupted mid-flight.
  useEffect(() => {
    if (!id) return;
    let attempts = 0;
    const MAX_ATTEMPTS = 20;
    const t = window.setInterval(() => {
      attempts++;
      const v = videoRef.current;
      if (!v) return;
      if (v.videoWidth > 0 || attempts > MAX_ATTEMPTS) {
        window.clearInterval(t);
        return;
      }
      v.load();
    }, 15000);
    return () => window.clearInterval(t);
  }, [id]);

  useEffect(() => {
    if (!id) return;
    connectSocket();
    joinProjectRoom(id);
    void api.get(`/projects/${id}`).then(async (r) => {
      setProjectName(r.data.project.name || 'Project');
      // An audio-only upload's filePath is the audio track — nothing the server can render.
      const serverVideo = r.data.project.video;
      serverHasSourceRef.current =
        Boolean(serverVideo?.filePath) && serverVideo?.kind !== 'audio';
      const src = r.data.project.kind === 'clip' ? r.data.project.clipSource : null;
      isClipProjectRef.current = !!src;
      isClipsVideoRef.current = r.data.project.kind === 'clips';
      if (src) {
        const sourceId = String(src.projectId);
        const win = { start: Number(src.start) || 0, end: Number(src.end) || 0 };
        clipWindowRef.current = win;
        if (realVideoRef.current) videoRef.current = clipClock(realVideoRef.current, win);
        setClipProject({
          sourceId,
          sourceName: src.projectName || 'the video',
          clipId: String(src.clipId),
          framing: (() => {
            const layout = readFraming(src.framing);
            return layout
              ? { mode: 'layout' as const, framing: layout }
              : clipFraming({ mode: src.crop?.mode ?? 'none', x: src.crop?.x ?? 0.5, track: src.crop?.track ?? [] });
          })(),
        });
        if (src.imported) {
          // The original came from a link: play just this clip's part of it.
          clipPartArgs.current = { sourceId, clipId: String(src.clipId), win };
          void loadClipPart();
        } else {
          setMediaProjectId(sourceId);
        }
        // Projects from before clips played their original kept a cut copy here: free it.
        void deleteSource(id).catch(() => undefined);
      } else {
        setMediaProjectId(id);
      }
      if (src) {
        // (handled above)
      } else if (serverVideo?.kind === 'audio') {
        void getSourceFile(id)
          .then((file) =>
            setMissingSource(
              file
                ? null
                : {
                    size: Number(serverVideo.originalSize) || 0,
                    durations: [serverVideo.originalDuration, serverVideo.duration]
                      .map(Number)
                      .filter((d) => d > 0),
                  },
            ),
          )
          .catch(() => undefined);
      }
      if (r.data.project.video?.duration) setDuration(r.data.project.video.duration);
      // Display size from upload probe (rotation-aware) — sizes the canvas
      // before the <video> element finishes loading metadata.
      const vw = Number(r.data.project.video?.width) || 0;
      const vh = Number(r.data.project.video?.height) || 0;
      if (vw > 0 && vh > 0) {
        savedVideoDims.current = { w: vw, h: vh };
        setVideoDims({ w: vw, h: vh });
      }
      const savedStyle = r.data.project.style || {};
      const settings = r.data.project.settings;
      if (r.data.project.masks?.status) setMasks(r.data.project.masks as MasksState);
      const rawBg = (savedStyle.backgroundColor as string) || 'rgba(0,0,0,0)';
      // Strip legacy opaque black caption boxes; keep white pill / custom fills.
      const isLegacyBlackBox =
        /^#000000$/i.test(rawBg) ||
        /^rgb\(\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(rawBg) ||
        /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*(0\.[2-9]\d*|1(\.0)?)\s*\)$/i.test(rawBg);
      const savedAspect = String(savedStyle.aspectRatio || '');
      const aspectRatio =
        savedAspect && savedAspect !== 'original' ? savedAspect : DEFAULT_ASPECT;
      const merged = {
        ...savedStyle,
        backgroundColor: isLegacyBlackBox ? 'rgba(0,0,0,0)' : rawBg,
        activeFill: savedStyle.activeFill || 'transparent',
        textTransform: savedStyle.textTransform || 'none',
        aspectRatio,
        // Older projects stored the display behavior as settings.captionMode.
        displayMode:
          (savedStyle.displayMode as DisplayMode) || legacyModeToDisplay(settings?.captionMode),
        displayWords: savedStyle.displayWords || settings?.batchSize || 5,
      };
      // CapCut-style: always materialize X/Y % so preview and export share one
      // coordinate system (presets fill in when older projects have nulls).
      const anchor = resolveCaptionAnchor(merged);
      // Stacked templates preview in the exact mode they burn in.
      const forcedMode = stackedDisplayMode(merged.template as string);
      if (forcedMode) merged.displayMode = forcedMode;
      setStyle((s) => ({
        ...s,
        ...merged,
        offsetX: anchor.offsetX,
        offsetY: anchor.offsetY,
        position: (matchPositionPreset(anchor) ||
          merged.position ||
          'center') as StyleState['position'],
      }));
      // Persist hydrated anchors + default 9:16 when aspect was missing/original.
      const stylePatch: Record<string, unknown> = {};
      if (savedStyle.offsetX == null || savedStyle.offsetY == null) {
        stylePatch.offsetX = anchor.offsetX;
        stylePatch.offsetY = anchor.offsetY;
        stylePatch.position = matchPositionPreset(anchor) || merged.position || 'center';
      }
      if (!savedAspect || savedAspect === 'original') {
        stylePatch.aspectRatio = DEFAULT_ASPECT;
      }
      if (forcedMode && savedStyle.displayMode !== forcedMode) {
        stylePatch.displayMode = forcedMode;
      }
      if (Object.keys(stylePatch).length) {
        // Same ordered queue as template switches, so a quick first click can't be overwritten by this.
        styleSaves.current = styleSaves.current
          .catch(() => undefined)
          .then(() => api.patch(`/projects/${id}/style`, stylePatch))
          .catch(() => undefined);
      }
      if (settings) {
        setOutputLanguage(settings.outputLanguage || 'keep_original');
      }
      spokenLanguageRef.current = {
        chosen: settings?.sourceLanguage,
        detected: r.data.project.transcription?.language,
      };
      // Caption now collects these choices before upload. Older untouched
      // projects start here with their stored/default settings as a fallback.
      const status = r.data.project.status as string;
      const caps = await getAllForProject(id);
      if (['uploaded', 'uploading'].includes(status)) {
        setCaptions(caps);
        if (!initialTranscriptionStarted.current && status === 'uploaded') {
          initialTranscriptionStarted.current = true;
          beginGeneration();
          setProcessing(true);
          setPipelineStage({ current: 'extracting', percent: 0 });
          didSeekToCaption.current = false;
          void api
            .post(`/projects/${id}/transcribe`, {
              sourceLanguage: settings?.sourceLanguage || 'auto',
              outputLanguage: settings?.outputLanguage || 'keep_original',
              keyterms: settings?.keyterms || [],
            })
            .catch((startError) => {
              initialTranscriptionStarted.current = false;
              setProcessing(false);
              const message = (startError as { response?: { data?: { message?: string } } }).response?.data?.message;
              setError(message || 'Could not start transcription. Return to Caption and try again.');
            });
        }
      } else if (['processing', 'transcribing', 'translating'].includes(status)) {
        // Pipeline already running (e.g. after a refresh) — resume streaming.
        // Do NOT finalize empty captions or late partials get dropped.
        beginGeneration();
        setProcessing(true);
        if (r.data.project.stage) setPipelineStage(r.data.project.stage);
      } else if ((caps.length === 0 || deferredIn(caps, 'all')) && ['ready', 'done', 'partial_error'].includes(status)) {
        // Finished while this page was closed (the one-shot captions:complete
        // event was missed): load the server's copy of the captions. A New
        // Clips video translated only its clips: this finishes the rest.
        void reloadFinalCaptions();
      } else {
        setCaptions(caps);
      }
    }).catch((err) => {
      // Previously unguarded — a throw here (deleted/foreign project id,
      // IndexedDB unavailable, a network blip) left the editor permanently
      // on default/blank state with no error banner and nothing distinct
      // from "still loading," discoverable only via an unhandled rejection
      // in the console.
      console.error('Failed to load project', err);
      setError('Failed to load this project - it may have been deleted, or try refreshing.');
    });
  }, [id, setCaptions, setPipelineStage, beginGeneration, reloadFinalCaptions, loadClipPart]);

  useEffect(() => {
    if (didSeekToCaption.current || !captions.length) return;
    const v = videoRef.current;
    if (!v) return;
    const start = captions[0].start;
    const lastEnd = captions[captions.length - 1].end;
    const t = v.currentTime;
    const parkedOutside =
      !Number.isFinite(t) || t < start - 0.05 || t >= lastEnd - 0.05 || v.ended;
    if (parkedOutside) {
      v.currentTime = Math.max(0, start + 0.05);
    }
    didSeekToCaption.current = true;
  }, [captions]);

  // Fit the preview canvas to the stage at the chosen aspect ratio, so the
  // canvas (and caption placement) always matches what gets exported.
  const aspectNumber = resolvePreviewAspect(style.aspectRatio, videoDims);
  useEffect(() => {
    const el = stageCanvasRef.current;
    if (!el) return;
    const compute = () => {
      const cw = el.clientWidth;
      const ch = el.clientHeight;
      if (!cw || !ch || !aspectNumber || aspectNumber <= 0) return;
      let w = cw;
      let h = cw / aspectNumber;
      if (h > ch) {
        h = ch;
        w = ch * aspectNumber;
      }
      setWrapSize({ w: Math.round(w), h: Math.round(h) });
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [aspectNumber]);

  // Keep a caption layer locked to the painted video frame (object-fit: contain).
  useEffect(() => {
    const wrap = videoWrapRef.current;
    const video = videoRef.current;
    if (!wrap) return;

    const measure = () => {
      const cw = wrap.clientWidth;
      const ch = wrap.clientHeight;
      if (!cw || !ch) return;
      if (clipCover) {
        // A cropped clip fills the frame (object-fit: cover): captions use all of it, like its export.
        setContentBox({ left: 0, top: 0, w: cw, h: ch });
        return;
      }

      // Must match object-fit:contain math — use the element's intrinsic size
      // when available so the caption layer lines up with the painted frame.
      const vw = video?.videoWidth || videoDims?.w || 0;
      const vh = video?.videoHeight || videoDims?.h || 0;
      if (!vw || !vh) {
        setContentBox({ left: 0, top: 0, w: cw, h: ch });
        return;
      }

      const videoRatio = vw / vh;
      const wrapRatio = cw / ch;
      let width: number;
      let height: number;
      let left: number;
      let top: number;
      if (wrapRatio > videoRatio + 0.001) {
        // Pillarbox — letterbox left/right
        height = ch;
        width = ch * videoRatio;
        left = (cw - width) / 2;
        top = 0;
      } else if (videoRatio > wrapRatio + 0.001) {
        // Letterbox — bars top/bottom
        width = cw;
        height = cw / videoRatio;
        left = 0;
        top = (ch - height) / 2;
      } else {
        width = cw;
        height = ch;
        left = 0;
        top = 0;
      }
      setContentBox({
        left: Math.round(left),
        top: Math.round(top),
        w: Math.round(width),
        h: Math.round(height),
      });
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    video?.addEventListener('loadedmetadata', measure);
    video?.addEventListener('loadeddata', measure);
    return () => {
      ro.disconnect();
      video?.removeEventListener('loadedmetadata', measure);
      video?.removeEventListener('loadeddata', measure);
    };
  }, [wrapSize, videoDims, clipCover]);

  // Captions as they appear on the video for the chosen display template.
  // Derived locally from the canonical captions — switching templates is
  // instant and never calls the caption/AI APIs.
  const displayCaptions = useMemo(
    () => deriveDisplayCaptions(captions, style.displayMode, style.displayWords),
    [captions, style.displayMode, style.displayWords],
  );

  // The timeline always shows clean phrase blocks (deduped, non-overlapping)
  // regardless of the display template, so blocks stay readable.
  const timelineCaptions = useMemo(
    () => deriveDisplayCaptions(captions, 'phrase', style.displayWords),
    [captions, style.displayWords],
  );

  const timelineDuration = useMemo(() => {
    const lastEnd = captions.length ? captions[captions.length - 1].end : 0;
    // Some containers (fresh recordings, webm) report duration=Infinity/NaN;
    // an unbounded duration would hang the ruler-mark loop below.
    const dur = Number.isFinite(duration) ? duration : 0;
    const end = Number.isFinite(lastEnd) ? lastEnd : 0;
    return Math.max(dur, end, 1);
  }, [duration, captions]);

  // Live mirrors for the rAF loop so it never needs to re-subscribe.
  const captionsLive = useRef(captions);
  captionsLive.current = captions;
  const timelineDurationLive = useRef(timelineDuration);
  timelineDurationLive.current = timelineDuration;

  const MIN_PPS = 56;
  const [timelineWidth, setTimelineWidth] = useState(0);
  useEffect(() => {
    const el = timelineScrollRef.current;
    if (!el) return;
    const measure = () => setTimelineWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pps = Math.max(MIN_PPS, (timelineWidth - 16) / timelineDuration);
  const ppsLive = useRef(pps);
  ppsLive.current = pps;
  const [timelineActiveIdx, setTimelineActiveIdx] = useState(-1);
  const timelineCaptionsLive = useRef(timelineCaptions);
  timelineCaptionsLive.current = timelineCaptions;

  // A clip project: the original plays only between the clip's in and out
  // points (stops at the end like any video) and is cropped live to the frame
  // chosen in the aspect menu, following the clip's face track.
  useEffect(() => {
    if (!clipProject) return;
    let raf = 0;
    let lastPos = '';
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const win = clipWindowRef.current;
      const v = realVideoRef.current;
      if (!win || !v) return;
      if (v.readyState >= 1 && !v.seeking) {
        if (v.currentTime >= win.end - 0.01) {
          if (!v.paused) v.pause();
          if (v.currentTime > win.end) v.currentTime = win.end;
        } else if (v.currentTime < win.start - 0.05) {
          v.currentTime = win.start;
        }
      }
      const aspect = parseAspect(styleRef.current.aspectRatio);
      const f = clipProject.framing;
      if (f.mode === 'layout') {
        // The clip's framing layout, drawn by the same function as the clip page and the export.
        const canvas = layoutCanvasRef.current;
        if (v.style.opacity !== '0') v.style.opacity = '0';
        if (canvas && v.videoWidth > 0 && v.readyState >= 2) {
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          const cw = Math.max(2, Math.round(canvas.clientWidth * dpr));
          const ch = Math.max(2, Math.round(canvas.clientHeight * dpr));
          const key = `${v.currentTime}|${cw}x${ch}`;
          if (key !== lastPos) {
            lastPos = key;
            if (canvas.width !== cw || canvas.height !== ch) {
              canvas.width = cw;
              canvas.height = ch;
            }
            const ctx = canvas.getContext('2d');
            if (ctx) {
              drawLayout(ctx, cw, ch, f.framing, v.videoWidth, v.videoHeight, (c, sx, sy, sw, sh, dx, dy, dw, dh) =>
                (c as CanvasRenderingContext2D).drawImage(v, sx, sy, sw, sh, dx, dy, dw, dh),
              );
            }
          }
        }
      } else if (f.mode === 'cover' && aspect && v.videoWidth > 0) {
        const pos = coverObjectPosition(v.videoWidth, v.videoHeight, aspect[0], aspect[1], cropXAt(f.track, v.currentTime - win.start));
        if (v.style.objectFit !== 'cover') v.style.objectFit = 'cover';
        if (pos !== lastPos) {
          lastPos = pos;
          v.style.objectPosition = pos;
        }
      } else if (v.style.objectFit) {
        v.style.objectFit = '';
        v.style.objectPosition = '';
        lastPos = '';
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clipProject]);

  // Playback tracking without re-rendering the page: the rAF loop writes the
  // clock / scrubber / playhead positions straight to the DOM, and only
  // touches React state when the active caption block changes (~every 1-2s).
  useEffect(() => {
    let raf = 0;
    let lastActive = -2;
    let lastTimelineActive = -2;
    let lastClock = '';
    let lastPx = -1;
    const tick = () => {
      // Schedule the next frame FIRST so an exception in a single frame can
      // never kill the loop (a dead loop = frozen playhead/clock/scrubber).
      raf = requestAnimationFrame(tick);
      try {
        const video = videoRef.current;
        const t = video?.currentTime ?? 0;
        const total = timelineDurationLive.current;

        const idx = findActiveCaption(captionsLive.current, t);
        if (idx !== lastActive) {
          lastActive = idx;
          setActiveIndex(idx);
        }
        const tlIdx = findActiveCaption(timelineCaptionsLive.current, t);
        if (tlIdx !== lastTimelineActive) {
          lastTimelineActive = tlIdx;
          setTimelineActiveIdx(tlIdx);
        }

        const clock = formatClock(t);
        if (clock !== lastClock && clockRef.current) {
          lastClock = clock;
          clockRef.current.textContent = clock;
        }

        const px = t * ppsLive.current;
        if (Math.abs(px - lastPx) > 0.25) {
          lastPx = px;
          if (playheadRulerRef.current) playheadRulerRef.current.style.left = `${px}px`;
          if (playheadTrackRef.current) playheadTrackRef.current.style.left = `${px}px`;
          // Keep the playhead in view while playing (the user scrolls freely
          // when paused).
          const scroller = timelineScrollRef.current;
          if (scroller && video && !video.paused && !timelineDragging.current) {
            const view = scroller.clientWidth;
            if (px < scroller.scrollLeft + 24 || px > scroller.scrollLeft + view - 48) {
              scroller.scrollLeft = Math.max(0, px - view * 0.2);
            }
          }
          const pct = Math.min(100, (t / total) * 100);
          const scrub = scrubberRef.current;
          if (scrub && !scrubberHeld.current) {
            scrub.value = String(Math.min(t, total));
            scrub.style.background = `linear-gradient(90deg, var(--cf-accent, var(--gold)) ${pct}%, var(--card-hover) ${pct}%)`;
          }
        }
      } catch {
        // Skip the bad frame; the next one recovers.
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const selectedCaptionIndex = selectedId
    ? captions.findIndex((caption) => caption._id === selectedId)
    : -1;
  const highlightedCaptionIndex = playing || selectedCaptionIndex < 0
    ? activeIndex
    : selectedCaptionIndex;

  const virtualizer = useVirtualizer({
    count: captions.length,
    getScrollElement: () => listRef.current,
    // Rows auto-measure (word chips make them variable height).
    estimateSize: () => 96,
    overscan: 8,
  });

  // Phrases list stays still during playback (auto-scrolling while playing
  // feels jumpy); when the video pauses or the user seeks, it jumps to the
  // caption at the playhead.
  useEffect(() => {
    if (activeIndex < 0) return;
    const el = document.activeElement;
    if (el && el.tagName === 'INPUT') return; // don't yank scroll while editing
    // NOTE: 'auto' (instant) on purpose — TanStack Virtual does not support
    // smooth scrolling with dynamically measured rows and it can wedge the
    // page in a scroll-correction loop.
    virtualizer.scrollToIndex(activeIndex, { align: 'center', behavior: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, playing]);

  // Ruler marks spaced for readability at the current zoom (~every 90px).
  const ruler = useMemo(() => {
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => s * pps >= 90) ?? 600;
    const marks: number[] = [];
    for (let t = 0; t <= timelineDuration; t += step) marks.push(t);
    return { step, marks };
  }, [timelineDuration, pps]);

  const seek = useCallback((seconds: number) => {
    if (videoRef.current) videoRef.current.currentTime = seconds;
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      if (v.ended || (dur > 0 && v.currentTime >= dur - 0.08)) {
        const first = captionsLive.current[0]?.start ?? 0;
        v.currentTime = first > 0 ? first : 0;
      }
      void v.play();
    } else {
      v.pause();
    }
  }, []);

  const skip = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      v.currentTime = Math.min(Math.max(0, v.currentTime + delta), v.duration || Infinity);
    },
    [],
  );

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  }, []);

  const changeVolume = useCallback((value: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = value;
    v.muted = value === 0;
    setVolume(value);
    setMuted(v.muted);
  }, []);

  const cycleRate = useCallback(() => {
    const rates = [0.5, 1, 1.5, 2];
    const v = videoRef.current;
    if (!v) return;
    const next = rates[(rates.indexOf(v.playbackRate) + 1) % rates.length] ?? 1;
    v.playbackRate = next;
    setRate(next);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const el = stageRef.current as (HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null;
    if (!el) return;
    const doc = document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void };
    if (fullscreen === 'page') {
      setFullscreen(null);
      return;
    }
    if (document.fullscreenElement ?? doc.webkitFullscreenElement) {
      const exit = document.exitFullscreen ?? doc.webkitExitFullscreen;
      void Promise.resolve(exit?.call(document)).catch(() => {});
      return;
    }
    const request = el.requestFullscreen ?? el.webkitRequestFullscreen;
    // No API (iPhone) or refused (in-app browsers): fill the window ourselves.
    if (!request) {
      setFullscreen('page');
      return;
    }
    try {
      void Promise.resolve(request.call(el)).catch(() => setFullscreen('page'));
    } catch {
      setFullscreen('page');
    }
  }, [fullscreen]);

  // Track native fullscreen (Esc / the system back gesture leave it too).
  useEffect(() => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    const sync = () => {
      const on = !!(document.fullscreenElement ?? doc.webkitFullscreenElement);
      setFullscreen((f) => (on ? 'native' : f === 'native' ? null : f));
    };
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('webkitfullscreenchange', sync);
    };
  }, []);

  // The page-filling view: Escape leaves it, and the page behind must not scroll.
  useEffect(() => {
    if (fullscreen !== 'page') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(null);
    };
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [fullscreen]);

  // Spacebar play/pause (ignored while typing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowLeft') {
        skip(-5);
      } else if (e.code === 'ArrowRight') {
        skip(5);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePlay, skip]);

  function seekFromTimeline(e: React.MouseEvent<HTMLDivElement>) {
    const el = timelineRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const seconds = (e.clientX - rect.left) / pps;
    seek(Math.min(timelineDuration, Math.max(0, seconds)));
  }

  // Stable callbacks (they read live captions via ref) so the memoized
  // CaptionOverlay / TimelineBlocks don't re-render on every page render.
  const saveCaption = useCallback(
    async (caption: Caption, text: string) => {
      if (!caption._id || !id) return;
      const updated = { ...caption, text };
      setCaptions(
        captionsLive.current.map((c) => (c._id === caption._id ? updated : c)),
      );
      await upsertOne(id, updated);
    },
    [id, setCaptions],
  );

  /**
   * Save text edited on a derived caption (video overlay / timeline block)
   * back into the canonical caption it came from.
   */
  const saveDerivedText = useCallback(
    (caption: DisplayCaption, text: string) => {
      const src = captionsLive.current.find((c) => c._id === (caption.sourceId ?? caption._id));
      if (!src) return; // spans several captions — edit in the Phrases panel
      if (src.text === caption.text) {
        void saveCaption(src, text);
        return;
      }
      const srcWords = src.text.split(/\s+/).filter(Boolean);
      const shownCount = caption.text.split(/\s+/).filter(Boolean).length;
      srcWords.splice(caption.wordOffset ?? 0, shownCount, ...text.split(/\s+/).filter(Boolean));
      void saveCaption(src, srcWords.join(' '));
    },
    [saveCaption],
  );

  /* ---------- Timeline: add a chunk, drag a chunk (lib/timelineEdit.ts) ---------- */

  /** True while a block is being dragged — playback's follow-scroll stands down. */
  const timelineDragging = useRef(false);
  /** Stored id of a chunk just added, until its block has opened for typing. */
  const [timelineEditId, setTimelineEditId] = useState<string | null>(null);
  const clearTimelineEditId = useCallback(() => setTimelineEditId(null), []);
  const [timelineNote, setTimelineNote] = useState('');
  useEffect(() => {
    if (!timelineNote) return;
    const t = window.setTimeout(() => setTimelineNote(''), 5000);
    return () => window.clearTimeout(t);
  }, [timelineNote]);

  /** A timeline edit changes which captions exist, so the whole set is saved. */
  const commitTimelineCaptions = useCallback(
    (next: Caption[]) => {
      if (!id) return;
      setCaptions(next);
      // A selected word's index may no longer point at the same word.
      setSelectedWordIdx(null);
      setPhrasePickerOpen(false);
      void replaceAllForProject(id, next);
    },
    [id, setCaptions],
  );

  /** A block was dropped: block id → new start, for it and any it displaced. */
  const moveTimelineBlocks = useCallback(
    (moves: Map<string, number>) => {
      commitTimelineCaptions(
        applyBlockMoves(
          captionsLive.current,
          timelineCaptionsLive.current,
          moves,
          newTimelineCaptionId,
          styleRef.current.displayWords,
        ),
      );
    },
    [commitTimelineCaptions],
  );

  /**
   * Add a chunk at the playhead — or, when the playhead is on a chunk, in the
   * nearest free space. It needs no audio behind it: it is plain text with a
   * start and an end, opened for typing straight away and draggable like any
   * other chunk.
   */
  const addTimelineChunk = useCallback(() => {
    const blocks = timelineCaptionsLive.current
      .filter((b) => b._id)
      .map((b) => ({ id: b._id as string, start: b.start, end: b.end }));
    const at = videoRef.current?.currentTime ?? 0;
    const slot = findFreeSlot(blocks, at, timelineDurationLive.current);
    if (!slot) {
      setTimelineNote('No empty space on the timeline - delete a chunk to make room.');
      return;
    }
    const caption = newCaption(newTimelineCaptionId(), slot);
    commitTimelineCaptions(inTimelineOrder([...captionsLive.current, caption]));
    setTimelineNote('');
    setTimelineEditId(caption._id ?? null);
    seek(slot.start);
    // Paused playback does not follow the playhead, so bring the new chunk into view.
    const scroller = timelineScrollRef.current;
    if (scroller) {
      const px = slot.start * ppsLive.current;
      const view = scroller.clientWidth;
      if (px < scroller.scrollLeft + 24 || px > scroller.scrollLeft + view - 200) {
        scroller.scrollLeft = Math.max(0, px - view * 0.3);
      }
    }
  }, [commitTimelineCaptions, seek]);

  /**
   * Delete a single word straight off the video preview (the × badge on the
   * selected word) — no trip to the Phrases panel. Uses the per-word
   * wordSources map (not sourceId/wordOffset, which only cover a display
   * caption backed by exactly one canonical caption) so this also works on
   * the common case where grouping merged words from several canonical
   * captions into the block currently on screen.
   */
  const deleteDerivedWord = useCallback(
    (caption: DisplayCaption, i: number) => {
      if (!id) return;
      const mapped = caption.wordSources?.[i];
      const srcId = mapped?.sourceId ?? caption.sourceId ?? caption._id;
      const srcIdx = mapped ? mapped.sourceIndex : i + (caption.wordOffset ?? 0);
      const src = srcId ? captionsLive.current.find((c) => c._id === srcId) : undefined;
      if (!src) return;
      const srcWords = src.text.split(/\s+/).filter(Boolean);
      if (srcIdx < 0 || srcIdx >= srcWords.length || srcWords.length <= 1) return;
      srcWords.splice(srcIdx, 1);
      const updated: Caption = {
        ...src,
        text: srcWords.join(' '),
        emphasis: src.emphasis ? src.emphasis.filter((_, wi) => wi !== srcIdx) : src.emphasis,
        wordStyles: src.wordStyles ? src.wordStyles.filter((_, wi) => wi !== srcIdx) : src.wordStyles,
      };
      setCaptions(captionsLive.current.map((c) => (c._id === src._id ? updated : c)));
      setSelectedWordIdx(null);
      setPhrasePickerOpen(false);
      void upsertOne(id, updated);
    },
    [id, setCaptions],
  );

  /**
   * Delete the whole caption chunk currently on screen (the "Delete" button
   * next to Apply To All in the resize/reposition confirm toolbar). Walks
   * every word in this display block via wordSources (not sourceIds alone —
   * a single canonical caption can straddle two adjacent display blocks when
   * a word-count/silence break lands mid-caption, so this only strips the
   * exact words that are actually part of THIS chunk) and drops any
   * canonical caption left with no words at all. Remaining captions are
   * renumbered so Phrases stays a clean, contiguous list.
   */
  const deleteDerivedChunk = useCallback(
    (caption: DisplayCaption) => {
      if (!id) return;
      const sources = caption.wordSources;
      if (!sources?.length) return;
      const removeBySource = new Map<string, Set<number>>();
      for (const w of sources) {
        if (!w.sourceId) continue;
        const set = removeBySource.get(w.sourceId) ?? new Set<number>();
        set.add(w.sourceIndex);
        removeBySource.set(w.sourceId, set);
      }
      if (!removeBySource.size) return;

      const kept: Caption[] = [];
      for (const c of captionsLive.current) {
        const remove = c._id ? removeBySource.get(c._id) : undefined;
        if (!remove) {
          kept.push(c);
          continue;
        }
        const words = c.text.split(/\s+/).filter(Boolean);
        const keptWords: string[] = [];
        const keptEmphasis: WordRole[] = [];
        const keptStyles: WordStyle[] = [];
        words.forEach((w, wi) => {
          if (remove.has(wi)) return;
          keptWords.push(w);
          keptEmphasis.push(c.emphasis?.[wi] ?? 'auto');
          keptStyles.push(c.wordStyles?.[wi] ?? {});
        });
        if (!keptWords.length) continue; // this canonical caption sat entirely inside the deleted chunk
        kept.push({
          ...c,
          text: keptWords.join(' '),
          emphasis: c.emphasis ? keptEmphasis : c.emphasis,
          wordStyles: c.wordStyles ? keptStyles : c.wordStyles,
        });
      }
      const renumbered = kept.map((c, i) => ({ ...c, sequence: i + 1 }));
      setCaptions(renumbered);
      setSelectedWordIdx(null);
      setPhrasePickerOpen(false);
      void replaceAllForProject(id, renumbered);
    },
    [id, setCaptions],
  );

  /** Click a word on the video → select it in the Phrases panel. Display
   *  captions are derived, so the click maps back to the canonical caption —
   *  via wordSources, since the clicked word may come from a different
   *  canonical caption than the display block's first word (merged group). */
  const overlayWordSelect = useCallback((caption: DisplayCaption, i: number) => {
    const mapped = caption.wordSources?.[i];
    setSelectedId(mapped?.sourceId ?? caption.sourceId ?? caption._id ?? null);
    setSelectedWordIdx(mapped ? mapped.sourceIndex : i + (caption.wordOffset ?? 0));
  }, []);

  /**
   * Apply a display change (template / words per caption) instantly and
   * persist it. This is a plain DB write — no caption regeneration, no AI.
   */
  function applyDisplay(patch: Partial<StyleState>) {
    // Merge into the full style before persisting so the DB always has a
    // complete template snapshot (not a partial that can leave displayMode stale).
    // Reset Antigravity-only fields unless the preset sets them explicitly.
    const next: StyleState = {
      ...styleRef.current,
      activeFill: 'transparent',
      textTransform: 'none' as const,
      ...patch,
    };
    // Same rule as the export: stacked templates own their display mode
    // (karaoke/word would flatten the hero/support sizing in the preview).
    const tpl = next.template;
    const forcedMode = stackedDisplayMode(tpl);
    if (forcedMode) next.displayMode = forcedMode;
    if (tpl === 'heroWord') {
      if (!next.highlightColor || next.highlightColor === '#FFFFFF') {
        next.highlightColor = '#FF2D9A';
      }
      next.fontWeight = 900;
      next.fontFamily = 'Montserrat';
    }
    commitDisplayStyle(next);
  }

  /** Switch to a template card: its whole look replaces the previous template's (lib/templateApply.ts). */
  function applyTemplate(card: UnifiedTemplate) {
    commitDisplayStyle(styleWithTemplate(styleRef.current, card) as StyleState);
  }

  /**
   * Show a style now and save it. The ref is updated at once so a quick second
   * change builds on this one, and saves go out one after another so the
   * server always ends on the last choice (rapid template clicks: last wins).
   */
  function commitDisplayStyle(next: StyleState) {
    styleRef.current = next;
    setStyle(next);
    styleSaves.current = styleSaves.current
      .catch(() => undefined)
      .then(() => api.patch(`/projects/${id}/style`, next))
      .catch(() => undefined);
  }

  /**
   * Rebuild the captions. `retranscribe` false rebuilds them from the
   * transcript the server already has — no transcription, nothing to pay for —
   * which is what a project whose captions are missing from this device needs;
   * true re-transcribes the audio (a language change, or no transcript left).
   */
  async function rebuild(retranscribe = true) {
    setBusy('rebuild');
    setError('');
    setHasFailedChunks(false);
    setCanRestoreCaptions(false);
    setRebuildPercent(0);
    beginGeneration();
    setProcessing(true);
    setPipelineStage({
      current: retranscribe ? 'extracting' : 'translating',
      percent: 0,
      message: retranscribe ? 'Starting full re-transcription…' : 'Rebuilding captions from the transcript…',
    });
    didSeekToCaption.current = false;
    try {
      await api.post(`/projects/${id}/rebuild`, { outputLanguage, retranscribe });
    } catch (e: unknown) {
      setError(
        (e as { response?: { data?: { message?: string } } })?.response?.data?.message ||
          'Rebuild failed',
      );
      setBusy('');
      setProcessing(false);
    }
  }

  /** Same full re-transcription as Regenerate Captions (the server has no
   *  cheaper partial-chunk path), but surfaced directly on the partial_error
   *  banner so a failed project has an obvious, one-click recovery action
   *  instead of requiring the user to find Regenerate in the Captions panel. */
  async function retryChunks() {
    setBusy('rebuild');
    setError('');
    setHasFailedChunks(false);
    setRebuildPercent(0);
    beginGeneration();
    setProcessing(true);
    setPipelineStage({ current: 'transcribing', percent: 0, message: 'Retrying failed parts…' });
    didSeekToCaption.current = false;
    try {
      await api.post(`/projects/${id}/retry-chunks`);
    } catch (e: unknown) {
      setError(
        (e as { response?: { data?: { message?: string } } })?.response?.data?.message ||
          'Retry failed',
      );
      setBusy('');
      setProcessing(false);
    }
  }

  async function saveStyle() {
    await api.patch(`/projects/${id}/style`, style);
  }

  async function setWordRole(caption: Caption, index: number, role: WordRole) {
    if (!caption._id || !id) return;
    const wordCount = caption.text.split(/\s+/).filter(Boolean).length;
    const roles: WordRole[] = Array.from(
      { length: wordCount },
      (_, i) => caption.emphasis?.[i] ?? 'auto',
    );
    // Exactly one Hero and one Support per phrase (matches AI agent).
    if (role === 'hero' || role === 'small') {
      for (let i = 0; i < roles.length; i++) {
        if (roles[i] === role) roles[i] = 'auto';
      }
    }
    roles[index] = role;
    const updated = { ...caption, emphasis: roles };
    setCaptions(captions.map((c) => (c._id === caption._id ? updated : c)));
    await upsertOne(id, updated);
  }

  function setWordStyle(caption: Caption, index: number, patch: WordStyle) {
    if (!caption._id || !id) return;
    const wordCount = caption.text.split(/\s+/).filter(Boolean).length;
    const wordStyles: WordStyle[] = Array.from({ length: wordCount }, (_, i) => ({
      scale: caption.wordStyles?.[i]?.scale ?? null,
      color: caption.wordStyles?.[i]?.color ?? null,
    }));
    wordStyles[index] = { ...wordStyles[index], ...patch };
    const updated = { ...caption, wordStyles };
    setCaptions(captions.map((c) => (c._id === caption._id ? updated : c)));
    // Sliders/color pickers fire rapidly while dragging — debounce the save.
    if (wordStyleSaveTimer.current) window.clearTimeout(wordStyleSaveTimer.current);
    const projectId = id;
    wordStyleSaveTimer.current = window.setTimeout(() => {
      // Previously fire-and-forget with no .catch() — a failure (IndexedDB
      // quota/unavailable) left the edit showing as applied in the UI
      // (setCaptions above already ran) while never actually persisting,
      // silently reverting on next load with zero indication anything went
      // wrong.
      void upsertOne(projectId, updated).catch((err) => {
        console.error('Failed to save word style', err);
        setError('Failed to save style change - it may not persist after reload.');
      });
    }, 450);
  }

  async function resetWordRoles(caption: Caption) {
    if (!caption._id || !id) return;
    const updated = { ...caption, emphasis: [], wordStyles: [] };
    setCaptions(captions.map((c) => (c._id === caption._id ? updated : c)));
    await upsertOne(id, updated);
  }

  /**
   * Text-behind-person toggle. The server flips style.behindPerson and, the
   * first time it's turned on, renders the person matte in the background
   * (progress arrives over the masks:* socket events above).
   */
  async function toggleBehindPerson(enabled: boolean) {
    if (!id) return;
    setStyle((s) => ({ ...s, behindPerson: enabled }));
    setError('');
    // The person cut-out runs on this device — in the preview (MediaPipe) and
    // in the on-device export (lib/export/personMatte.ts) — so only the
    // setting needs saving. A server render builds its own matte when it runs.
    try {
      await api.patch(`/projects/${id}/style`, { behindPerson: enabled });
    } catch (e: unknown) {
      setStyle((s) => ({ ...s, behindPerson: !enabled }));
      const data = (e as { response?: { data?: { message?: string } } })?.response?.data;
      setError(data?.message || 'Could not update text behind person');
    }
  }

  /**
   * The matte is actually being built right now — 'queued' before the worker
   * picks it up, 'running' once frames are flowing. Anything else (idle, done,
   * failed) is a sentence, not a bar.
   */
  const matteBusy: 'queued' | 'running' | null =
    masks.status === 'queued' || masks.status === 'running' ? masks.status : null;

  /** "about 40s left" / "about 2m left" — only once the estimate is worth showing. */
  const matteEtaLabel = (() => {
    if (matteEtaSec === null || matteEtaSec < 2) return '';
    return matteEtaSec < 90
      ? `- about ${matteEtaSec}s left`
      : `- about ${Math.round(matteEtaSec / 60)}m left`;
  })();

  const masksHint = (() => {
    if (!style.behindPerson) {
      return 'Cuts the video around the person so captions sit behind them. Only the stretches where a phrase sits behind the person are processed.';
    }
    switch (masks.status) {
      case 'queued':
        return 'Preparing the person matte - queued…';
      case 'running':
        return `Preparing the person matte… ${masksPercent}%`;
      case 'done':
        return 'Matte ready. The preview cut-out is approximate; the export uses the high-quality matte.';
      case 'failed':
        return `Matte failed: ${masks.error || 'unknown error'}. Export again, or turn the toggle off and on, to retry.`;
      default:
        return 'Preparing the person matte…';
    }
  })();

  /** Current value of one Blockbuster knob, falling back to the authored default. */
  function kineticParam(key: keyof KineticParams): number {
    const v = style.kinetic?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : KINETIC_PARAM_DEFAULTS[key];
  }

  /**
   * Update the Blockbuster knobs (`null` = back to the authored look). The
   * preview follows immediately; the PATCH is debounced because range inputs
   * fire on every pixel of a drag.
   */
  function setKineticParams(patch: Partial<KineticParams> | null) {
    const kinetic: KineticParams = patch
      ? { ...KINETIC_PARAM_DEFAULTS, ...(styleRef.current.kinetic ?? {}), ...patch }
      : { ...KINETIC_PARAM_DEFAULTS };
    setStyle((s) => ({ ...s, kinetic }));
    if (kineticSaveTimer.current) window.clearTimeout(kineticSaveTimer.current);
    kineticSaveTimer.current = window.setTimeout(() => {
      void api.patch(`/projects/${id}/style`, { kinetic }).catch((err) => {
        console.error('Failed to save kinetic style', err);
        setError('Failed to save style change - it may not persist after reload.');
      });
    }, 450);
  }

  /**
   * Commit a whole-chunk drag-resize and/or reposition from the video
   * overlay: either just the caption(s) behind the resized/moved display
   * block ("Current Preset"), or every caption in the project ("Apply To All").
   */
  async function handleChunkStyleCommit(
    caption: DisplayCaption,
    patch: { sizeScale?: number; offsetX?: number; offsetY?: number; behindPerson?: boolean | null },
    scope: 'chunk' | 'all',
  ) {
    if (!id) return;
    // "This chunk" = the canonical caption that owns the on-screen chunk
    // (displayCaptions styleSourceId, a stable _id); "all" = every caption of this video.
    const current = useCaptionStore.getState().captions;
    const keys = Object.keys(patch);
    const sizePos: string[] = keys.filter((k) => k === 'sizeScale' || k === 'offsetX' || k === 'offsetY');
    let entries: ChunkStyleSnapshot;
    if (scope === 'all') {
      // Every caption gets the value, and per-part overrides of the same
      // fields are dropped so the size really applies to every chunk.
      entries = current
        .filter((c) => c._id)
        .map((c) => ({ id: c._id!, values: { ...patch, chunkStyles: withoutPartFields(c.chunkStyles, sizePos) } }));
    } else {
      const ownerId = caption.styleSourceId ?? caption.sourceId ?? caption._id;
      const owner = current.find((c) => c._id === ownerId);
      if (!owner?._id) return;
      const n = owner.text.split(/\s+/).filter(Boolean).length;
      const [from, to] = caption.styleWords ?? [0, n - 1];
      if (!sizePos.length || (from <= 0 && to >= n - 1)) {
        // The chunk shows the whole caption: a caption-level value.
        entries = [{ id: owner._id, values: { ...patch, chunkStyles: withoutPartFields(owner.chunkStyles, sizePos) } }];
      } else {
        // Only part of the caption is on screen: store it for these words.
        const parts = (owner.chunkStyles ?? []).filter((r) => r.to < from || r.from > to);
        const same = owner.chunkStyles?.find((r) => r.from === from && r.to === to);
        const part: ChunkStyle = { ...(same ?? {}), from, to };
        for (const k of sizePos) (part as unknown as Record<string, unknown>)[k] = (patch as Record<string, unknown>)[k];
        const rest = Object.fromEntries(Object.entries(patch).filter(([k]) => !sizePos.includes(k)));
        entries = [{ id: owner._id, values: { ...rest, chunkStyles: [...parts, part].sort((a, b) => a.from - b.from) } }];
      }
    }
    if (!entries.length) return;
    const targetIds = entries.map((e) => e.id);
    const before = snapshotChunkStyle(current, targetIds, [...new Set([...(keys as ChunkStyleKey[]), 'chunkStyles' as const])]);
    await applyChunkStyle(entries);
    chunkHistory.current.undo.push(before);
    if (chunkHistory.current.undo.length > 50) chunkHistory.current.undo.shift();
    chunkHistory.current.redo = [];
  }

  /** Write per-caption size/position values to the captions and this device's store. */
  async function applyChunkStyle(entries: ChunkStyleSnapshot) {
    if (!id) return;
    const byId = new Map(entries.map((e) => [e.id, e.values]));
    const updated = useCaptionStore
      .getState()
      .captions.map((c) => (c._id && byId.has(c._id) ? ({ ...c, ...byId.get(c._id) } as Caption) : c));
    setCaptions(updated);
    await Promise.all(updated.filter((c) => c._id && byId.has(c._id)).map((c) => upsertOne(id, c)));
  }

  /** Undo / redo of on-video size and position changes (Ctrl/Cmd+Z, Ctrl+Shift+Z or Ctrl+Y). */
  const chunkHistory = useRef<{ undo: ChunkStyleSnapshot[]; redo: ChunkStyleSnapshot[] }>({ undo: [], redo: [] });
  const stepChunkHistory = useCallback(
    (direction: 'undo' | 'redo') => {
      const h = chunkHistory.current;
      const entry = (direction === 'undo' ? h.undo : h.redo).pop();
      if (!entry) return false;
      const keys = [...new Set(entry.flatMap((e) => Object.keys(e.values)))] as ChunkStyleKey[];
      const inverse = snapshotChunkStyle(useCaptionStore.getState().captions, entry.map((e) => e.id), keys);
      (direction === 'undo' ? h.redo : h.undo).push(inverse);
      void applyChunkStyleRef.current(entry);
      return true;
    },
    [],
  );
  const applyChunkStyleRef = useRef(applyChunkStyle);
  applyChunkStyleRef.current = applyChunkStyle;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const k = e.key.toLowerCase();
      const dir = k === 'z' ? (e.shiftKey ? 'redo' : 'undo') : k === 'y' ? 'redo' : null;
      if (dir && stepChunkHistory(dir)) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stepChunkHistory]);

  /**
   * Push one phrase behind the speaker, or pull it back in front.
   *
   * Stored per caption as a tri-state: null follows the project's
   * style.behindPerson, true/false override it. That mirrors how sizeScale and
   * offsetX/offsetY already work, so an untouched chunk keeps behaving exactly
   * as it did before this control existed. The export turns the same values
   * into ffmpeg `enable=` windows (behindPersonRanges in export.service.ts).
   */
  async function setChunkBehindPerson(captionId: string, value: boolean | null) {
    if (!id) return;
    const updated = captions.map((c) => (c._id === captionId ? { ...c, behindPerson: value } : c));
    setCaptions(updated);
    const target = updated.find((c) => c._id === captionId);
    if (target) await upsertOne(id, target);
    // Nothing to request from the server: the cut-out for this phrase is
    // computed on this device, in the preview and in the on-device export.
  }

  const openExportModal = useCallback(() => setShowExport(true), []);
  const closeExportModal = useCallback(() => {
    const wasRendering = exportStatus === 'rendering';
    setShowExport(false);
    // Clear render UI so reopening isn't stuck on "Rendering N%".
    setExportStatus('idle');
    setExportPercent(0);
    setExportError('');
    setExportWarning('');
    setExportDetail('');
    // Actually stop the render — closing the panel is Cancel.
    const attachUpload = attachUploadRef.current;
    if (attachUpload) {
      // Still uploading the video for a cloud render — nothing is rendering yet.
      attachUploadRef.current = null;
      attachUpload.abort();
    } else if (wasRendering && prepareAbortRef.current) {
      prepareAbortRef.current.abort();
    } else if (wasRendering && deviceExportRef.current) {
      deviceExportRef.current.cancel();
    } else if (wasRendering && id) {
      void api.post(`/projects/${id}/export/cancel`).catch(() => undefined);
    }
  }, [exportStatus, id]);
  const downloadSrt = useCallback(() => {
    if (!id) return;
    const srt = captionsToSrt(captionsLive.current);
    const blob = new Blob([srt], { type: 'application/x-subrip' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `captions-${id}.srt`;
    a.click();
    URL.revokeObjectURL(url);
  }, [id]);

  useEffect(() => {
    useEditorChromeStore.getState().setChrome({
      active: true,
      onExport: openExportModal,
      onDownloadSrt: downloadSrt,
    });
    return () => useEditorChromeStore.getState().clearChrome();
  }, [openExportModal, downloadSrt]);

  /**
   * Render on this device (WebCodecs worker). Returns 'done' or 'stop' when
   * the export is settled, 'retry' when the render failed in a way another
   * attempt on this device can fix, 'fallback' only when the admin turned
   * device exports off. A failed device render no longer moves to the server
   * (see the commented block in the catch below). Plan errors from the
   * authorize call are rethrown so the caller shows the pricing popup.
   */
  async function renderOnDevice(
    route: Extract<ExportRoute, { path: 'device' }>,
    styleSnap: StyleState,
    attempt = 1,
  ): Promise<'done' | 'stop' | 'retry' | 'fallback'> {
    if (!id) return 'stop';
    setExportWhere('device');
    setExportDetail('Checking your plan…');
    try {
      await authorizeDeviceExport(id, {
        quality: exportQuality,
        format: exportFormat,
        template: styleSnap.template,
        width: route.width,
        height: route.height,
      });
    } catch (err) {
      const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
      if (code === 'CLIENT_EXPORT_DISABLED') {
        setExportWhere('server');
        return 'fallback';
      }
      throw err;
    }

    await evictOldExportsIfNeeded(80).catch(() => 0);
    const exportId = crypto.randomUUID();
    const prepare = new AbortController();
    prepareAbortRef.current = prepare;
    let handle: DeviceExportHandle | null = null;
    // Keep a phone awake for the render, and warn before the tab is closed.
    type WakeLock = { release(): Promise<void> };
    const wakeLock = await (navigator as unknown as { wakeLock?: { request(type: 'screen'): Promise<WakeLock> } })
      .wakeLock?.request('screen')
      .catch(() => null);
    const warnBeforeLeaving = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeLeaving);
    try {
      // Non-kinetic templates first measure the preview's own caption layout
      // in this document (a few seconds for a long video).
      const win = clipProject ? clipWindowRef.current : null;
      const job = await buildDeviceExportJob({
        exportId,
        source: route.source,
        width: route.width,
        height: route.height,
        durationSec: win ? win.end - win.start : route.durationSec,
        format: exportFormat,
        style: styleSnap,
        // A clip: its captions back on the original's timeline, then trimmed and cropped like the preview.
        captions: win ? shiftCaptions(captions, win.start) : captions,
        ...(win && clipProject ? { trim: { start: win.start, end: win.end }, framing: clipProject.framing } : {}),
        frameRate: exportFrameRate,
        signal: prepare.signal,
        onPrepare: (done, total) => {
          setExportDetail(`Preparing captions… ${done}/${total}`);
          setExportPercent(Math.round((done / Math.max(1, total)) * 3));
        },
      }).catch((err) => {
        throw prepare.signal.aborted
          ? new DeviceExportError('CANCELLED', 'Export cancelled')
          : new DeviceExportError('FAILED', `Couldn’t prepare the captions: ${err instanceof Error ? err.message : String(err)}`);
      });
      if (prepareAbortRef.current === prepare) prepareAbortRef.current = null;
      const startedAt = performance.now();
      handle = startDeviceExport(job, (p) => {
        setExportPercent(Math.max(0, Math.min(99, Math.round(p.percent))));
        setExportDetail(describeDeviceProgress(p, startedAt));
      });
      deviceExportRef.current = handle;
      const result = await handle.promise;
      const meta = { quality: exportQuality, format: exportFormat, template: styleSnap.template };
      const language = captionLanguageLabel(
        spokenLanguageRef.current.chosen,
        spokenLanguageRef.current.detected,
        outputLanguage,
      );
      await saveDeviceExportRecord({
        id: exportId,
        projectId: id,
        title: projectName,
        ...meta,
        result,
        language,
        // A clip's render is never "the project's last video" (see retention.deleteVideo).
        ...(clipProject ? { clipId: clipProject.clipId } : {}),
      }).catch(
        (err) => console.warn('[export] could not list the render in Recent exports', err),
      );
      try {
        await completeDeviceExport(id, result, { ...meta, templateKey: styleSnap.templateKey });
        serverHasSourceRef.current = false;
      } catch (err) {
        // The file is fine and on this device; only the bookkeeping missed.
        console.warn('[export] server did not record the finished render', err);
      }
      setSavedAs('');
      setDeviceResult({
        id: exportId,
        opfsPath: result.outputPath,
        fileName: exportFileName(projectName, exportQuality, exportFormat),
        renderMs: result.renderMs,
        sizeBytes: result.sizeBytes,
      });
      if (route.notes.length) setExportWarning(route.notes.join(' '));
      setExportDetail('');
      setExportPercent(100);
      setExportStatus('done');
      return 'done';
    } catch (err) {
      const e = err instanceof DeviceExportError ? err : new DeviceExportError('FAILED', String(err));
      if (e.code === 'CANCELLED') {
        void reportDeviceExportFailure(id, { code: e.code, message: e.message, fallback: false });
        return 'stop';
      }
      console.warn(`[export] on-device render failed (${e.code}, attempt ${attempt})`, e.message);
      // Awaited: a retry re-authorizes, and a late failure report would mark
      // that new render as failed on the server.
      await reportDeviceExportFailure(id, { code: e.code, message: e.message, fallback: false }).catch(() => undefined);
      setExportDetail('');
      setExportPercent(0);

      // SERVER FALLBACK (disabled): a failed device render used to continue on
      // the server, uploading this device's copy of the video first
      // (startExport). Kept for reference; re-enable by restoring these lines
      // and the 'fallback' handling in startExport.
      //   setExportWhere('server');
      //   return 'fallback';

      // Retrying can't fix a full disk or a video this browser can't decode.
      const retryable = e.code !== 'STORAGE' && e.code !== 'UNSUPPORTED';
      if (retryable && attempt < DEVICE_RENDER_ATTEMPTS) return 'retry';
      setExportStatus('error');
      setExportError(
        e.code === 'STORAGE'
          ? 'Not enough free storage to save the video. Delete some videos from Recent Videos and try again.'
          : e.code === 'UNSUPPORTED'
            ? 'This browser can’t export this video. Try the latest Chrome or Edge on a computer.'
            : 'Export failed. Please try again.',
      );
      return 'stop';
    } finally {
      window.removeEventListener('beforeunload', warnBeforeLeaving);
      void wakeLock?.release().catch(() => undefined);
      if (prepareAbortRef.current === prepare) prepareAbortRef.current = null;
      if (handle && deviceExportRef.current === handle) deviceExportRef.current = null;
    }
  }

  /** "Locate file" on an audio-only project: accept the original only if it matches, keep it on this device. */
  async function locateOriginalFile(file: File) {
    if (!id || !missingSource) return;
    setLocateBusy(true);
    setLocateError('');
    try {
      const located = await locateOriginal(id, missingSource, file);
      if (!located.ok) {
        setLocateError(located.error);
        return;
      }
      setMissingSource(null);
      setVideoSourceKey((k) => k + 1);
    } catch (err) {
      setLocateError(err instanceof Error ? err.message : 'Couldn’t load that file');
    } finally {
      setLocateBusy(false);
    }
  }

  async function startExport() {
    setExportError('');
    setExportWarning('');
    setExportPercent(0);
    setExportStatus('rendering');
    setExportDetail('');
    setDeviceResult(null);
    setExportWhere(null);
    try {
      const styleSnap: StyleState = buildExportStyle(styleRef.current, { defaultAspect: DEFAULT_ASPECT });
      // Captions no longer live in Mongo — this is the export's SOLE caption
      // source (not an override of a DB read), so it must be the full shape.
      const captionsSnap = captions
        .filter((c) => c._id)
        .map((c) => ({
          _id: c._id as string,
          sequence: c.sequence,
          start: c.start,
          end: c.end,
          text: c.text,
          originalText: c.originalText,
          words: c.words,
          emphasis: c.emphasis,
          wordStyles: c.wordStyles,
          sizeScale: c.sizeScale,
          behindPerson: c.behindPerson ?? null,
          offsetX: c.offsetX,
          offsetY: c.offsetY,
          // Sizes/positions set for part of this caption ("Apply to this chunk").
          ...(c.chunkStyles?.length ? { chunkStyles: c.chunkStyles } : {}),
          // Hand-placed on the timeline: the server must group it on its own too.
          ownBlock: c.ownBlock,
        }));
      // Always persist + send concrete aspect (9:16 / 16:9) — never "original".
      setStyle((s) => ({ ...s, aspectRatio: styleSnap.aspectRatio }));
      await api.patch(`/projects/${id}/style`, styleSnap);

      const route = await chooseExportRoute({
        // A clip project renders its original, trimmed and cropped on this device.
        projectId: clipProject?.sourceId ?? id!,
        clientExportEnabled: flags.clientExportEnabled,
        serverHasSource: clipProject ? false : serverHasSourceRef.current,
        style: styleSnap,
        captions,
        quality: exportQuality,
        format: exportFormat,
        fallbackDims: savedVideoDims.current
          ? { width: savedVideoDims.current.w, height: savedVideoDims.current.h }
          : undefined,
        // A linked video's clip renders from its part (clipWindowRef is already on its timeline).
        media: clipPart?.status === 'ready' ? { file: clipPart.file, probe: clipPart.probe } : undefined,
      });
      console.info('[export] route:', route.path, route.path === 'device' ? `${route.width}x${route.height}` : route.reason);
      if (route.path === 'device') {
        // Failed renders retry on this device instead of moving to the server.
        let outcome = await renderOnDevice(route, styleSnap, 1);
        for (let attempt = 2; outcome === 'retry' && attempt <= DEVICE_RENDER_ATTEMPTS; attempt++) {
          setExportDetail('Retrying…');
          outcome = await renderOnDevice(route, styleSnap, attempt);
        }
        // Only the admin switch (CLIENT_EXPORT_DISABLED) still continues on the server.
        if (outcome !== 'fallback') return;
      } else if (route.path === 'none') {
        setExportStatus('error');
        setExportError(
          'The original video file is needed to export this project. Use “Locate file” above the preview, or upload the video again.',
        );
        return;
      }

      // A failed or handed-over device render continues on the server, which
      // may first need this device's copy of the video.
      const uploadFirst =
        route.path === 'server' ? route.uploadFirst : serverHasSourceRef.current ? undefined : route.source;
      if (uploadFirst && isClipsVideoRef.current) {
        setExportStatus('error');
        setExportError(
          'This export can only run on the server, and a Clips video never leaves your device. Pick a different caption style, or render the clips from the Clips page.',
        );
        return;
      }
      if (uploadFirst) {
        // The server has no copy of the video (audio-only upload, or released
        // after an export) — send this device's copy before it can render.
        const upload = new AbortController();
        attachUploadRef.current = upload;
        const uploading = (pct: number) => `Preparing export… ${pct}%`;
        setExportDetail(uploading(0));
        try {
          await uploadVideoToProject(
            id!,
            uploadFirst,
            (p) => {
              setExportPercent(p.percent);
              setExportDetail(uploading(p.percent));
            },
            upload.signal,
          );
        } catch (err) {
          // Cancel closed and reset the modal already.
          if (upload.signal.aborted) return;
          throw err;
        } finally {
          if (attachUploadRef.current === upload) attachUploadRef.current = null;
        }
        serverHasSourceRef.current = true;
        setExportPercent(0);
        setExportDetail('');
      }

      setExportWhere('server');
      await api.post(`/projects/${id}/export`, {
        quality: exportQuality,
        format: exportFormat,
        captionMode: 'burned',
        style: styleSnap,
        captions: captionsSnap,
      });
    } catch (e: unknown) {
      const data = (e as { response?: { data?: { message?: string; code?: string } } })?.response?.data;
      const planErr = resolvePlanError(data);
      if (planErr?.showUpgrade) {
        // Free-plan export quota is exhausted — surface the pricing popup
        // in place of the export modal instead of a dead-end error banner.
        setShowExport(false);
        setExportStatus('idle');
        setExportPlanError(planErr);
        return;
      }
      setExportStatus('error');
      setExportError(data?.message || 'Export failed');
    }
  }

  async function downloadVideo() {
    if (!id) return;
    setDownloading(true);
    setDownloadError('');
    if (deviceResult) {
      try {
        await downloadLocalFile(deviceResult.opfsPath, deviceResult.fileName);
        setSavedAs(deviceResult.fileName);
        void markExportDownloaded(deviceResult.id, deviceResult.fileName).catch(() => undefined);
      } catch (err) {
        setDownloadError(err instanceof Error ? err.message : 'Download failed - try again');
      } finally {
        setDownloading(false);
      }
      return;
    }
    try {
      // Cheap JSON check first — a plain navigation (below) can't report a
      // JSON error back to this code, so if the export record already
      // expired, clicking Download would otherwise just silently hand the
      // browser a JSON error file instead of the video with no feedback.
      const { data } = await api.get(`/projects/${id}`);
      if (data.project?.export?.status !== 'done') {
        throw new Error('Export is no longer available - render again');
      }
      // Hand the actual (often tens-of-MB) transfer to the browser's native
      // download manager via a direct navigation instead of buffering the
      // whole file into a JS Blob through XHR — the blob/XHR path was
      // failing with an opaque "Network Error" on real exports. The
      // httpOnly auth cookie still rides along on this top-level GET
      // (SameSite is 'lax' in dev, 'strict' same-site or 'none' cross-site
      // in production — all of which permit cookies on an anchor-triggered
      // navigation like this).
      const a = document.createElement('a');
      a.href = `${API_URL}/api/export/${id}/download?type=video`;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      console.error('Video download failed', err);
      setDownloadError(err instanceof Error ? err.message : 'Download failed - try again');
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div className="studio">
      {error && (
        <div className="error-banner studio-error">
          <span>{error}</span>
          {hasFailedChunks && (
            <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void retryChunks()}>
              Retry failed parts
            </button>
          )}
          {canRestoreCaptions && !hasFailedChunks && (
            <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void rebuild(false)}>
              Restore captions
            </button>
          )}
        </div>
      )}

      <div className={`studio-body ${drawerOpen ? 'drawer-open' : 'drawer-closed'}`}>
        <div className={`studio-drawer ${drawerOpen ? 'is-open' : 'is-closed'}${drawerOpen && panel === 'templates' ? ' is-wide' : ''}`}>
        <nav className="studio-rail">
          {RAIL_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`rail-item ${drawerOpen && panel === item.id ? 'active' : ''}`}
              onClick={() => {
                // Clicking the active tool again tucks the drawer away.
                if (drawerOpen && panel === item.id) setDrawerOpen(false);
                else {
                  setPanel(item.id);
                  setDrawerOpen(true);
                }
              }}
              title={item.label}
            >
              <RailIcon id={item.id} />
              <span>{item.label}</span>
            </button>
          ))}
          <div className="rail-spacer" />
          <button
            type="button"
            className="rail-item rail-collapse"
            title={drawerOpen ? 'Hide panel' : 'Show panel'}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            <CaretLeft size={20} weight="bold" aria-hidden="true" mirrored={!drawerOpen} />
            <span>{drawerOpen ? 'Hide' : 'Show'}</span>
          </button>

          <div className="rail-account">
            <button
              type="button"
              ref={accountBtnRef}
              className={`rail-account-trigger ${accountMenuOpen ? 'is-open' : ''}`}
              title={user?.name}
              onClick={() => setAccountMenuOpen((v) => !v)}
            >
              <AccountAvatar name={user?.name} avatarUrl={user?.avatarUrl} className="rail-account-avatar" />
              <span className="rail-account-name">{user?.name}</span>
            </button>
            {accountMenuOpen && accountMenuPos && (
              <div
                className="rail-account-menu"
                ref={accountMenuRef}
                style={{ left: accountMenuPos.left, bottom: accountMenuPos.bottom }}
              >
                <PlanBadge
                  plan={user?.plan}
                  planName={user?.planName}
                  onUpgradeClick={() => {
                    setAccountMenuOpen(false);
                    setPricingOpen(true);
                  }}
                />
                <ConnectGooglePhotoButton hasPhoto={Boolean(user?.avatarUrl)} className="rail-account-menu-google" />
                <button
                  type="button"
                  className="rail-account-menu-logout"
                  onClick={async () => {
                    await logout();
                    navigate('/login');
                  }}
                >
                  <SignOut size={18} aria-hidden="true" />
                  Log out
                </button>
              </div>
            )}
          </div>
        </nav>

        {drawerOpen && (
        <aside className="studio-panel">
          {panel === 'captions' && (
            <>
              <div className="panel-header">
                <h3>Captions</h3>
                <span className="panel-count">{captions.length} items</span>
              </div>
              <div className="captions-tools">
              {clipProject ? (
                <p className="muted tiny clip-project-note">
                  These are the clip’s captions, copied from {clipProject.sourceName} — edit them here in the
                  Phrases list or on the timeline. Nothing is cut, re-transcribed or regenerated: the export
                  trims and crops the original, and changes stay with this clip.
                </p>
              ) : (
              <div className="panel-controls">
                <label>
                  Language
                  <PremiumSelect ariaLabel="Caption language" variant="inspector" value={outputLanguage} onChange={setOutputLanguage}
                    options={CAPTION_LANGUAGE_OPTIONS.map((o) => ({ value: o.value, label: o.short }))} />
                </label>
                <button type="button" className="btn primary full" disabled={!!busy} onClick={() => void rebuild()}>
                  {busy === 'rebuild'
                    ? rebuildPercent > 0
                      ? `Generating… ${rebuildPercent}%`
                      : 'Generating…'
                    : 'Regenerate Captions'}
                </button>
                <p className="muted tiny">
                  Use after changing language or if captions are missing parts of the video.
                </p>
              </div>
              )}
              </div>
            </>
          )}

          {panel === 'text' && (
            <>
              <div className="panel-header">
                <h3>Text</h3>
              </div>
              <div className="panel-scroll">
                <div className="props-section">
                  <h4 className="props-heading">Text</h4>
                  <label className="props-field">
                    Font
                    <PremiumSelect ariaLabel="Font" variant="inspector" value={style.fontFamily}
                      onChange={(fontFamily) => setStyle({ ...style, fontFamily })}
                      options={FONT_GROUPS.flatMap((group) => group.fonts.map((font) => ({
                        value: font, label: font, group: group.label, fontFamily: font,
                      })))} />
                  </label>
                  <div className="font-preview" style={{ fontFamily: style.fontFamily }}>
                    Zindagi tab badalti hai
                  </div>
                  <label className="props-field">
                    <span>
                      Size <span className="gold-value">{style.fontSize}px</span>
                    </span>
                    <input
                      type="range"
                      min={24}
                      max={96}
                      value={style.fontSize}
                      onChange={(e) => setStyle({ ...style, fontSize: Number(e.target.value) })}
                    />
                  </label>
                  <h4 className="props-heading">Appearance</h4>
                  <label className="props-field">
                    Color
                    <button
                      type="button"
                      className="swatch"
                      style={{ background: style.color }}
                      onClick={() => setShowPicker((s) => !s)}
                    />
                  </label>
                  {showPicker && (
                    <HexColorPicker color={style.color} onChange={(color) => setStyle({ ...style, color })} />
                  )}
                  <label className="props-field">
                    Highlight color
                    <div className="word-swatches">
                      {HIGHLIGHT_SWATCHES.map((color) => (
                        <button
                          key={color}
                          type="button"
                          className={`word-swatch ${
                            style.highlightColor.toUpperCase() === color ? 'active' : ''
                          }`}
                          style={{ background: color }}
                          title={color}
                          onClick={() => applyDisplay({ highlightColor: color })}
                        />
                      ))}
                      <button
                        type="button"
                        className={`word-swatch custom ${showHlPicker ? 'active' : ''}`}
                        title="Custom highlight color"
                        onClick={() => setShowHlPicker((v) => !v)}
                      >
                        +
                      </button>
                    </div>
                  </label>
                  {showHlPicker && (
                    <HexColorPicker
                      color={style.highlightColor}
                      onChange={(highlightColor) => setStyle({ ...style, highlightColor })}
                    />
                  )}
                  <p className="muted tiny">
                    Used for hero words, the karaoke highlight and marked words.
                  </p>
                </div>
                <div className="props-section">
                  <h4 className="props-heading">Layout</h4>
                  <label className="props-field">
                    Position
                    <PremiumSelect ariaLabel="Caption position" variant="inspector"
                      value={
                        matchPositionPreset(resolveCaptionAnchor(style)) ?? 'custom'
                      }
                      onChange={(selected) => {
                        if (selected === 'custom') return;
                        const position = selected as CaptionPosition;
                        // Always write concrete X/Y % (CapCut-style). Export
                        // maps these to pixels — never a separate "preset only"
                        // code path that can drift from the preview.
                        applyDisplay({
                          position,
                          ...POSITION_PRESETS[position],
                        });
                      }}
                      options={[
                        { value: 'top', label: 'Top' },
                        { value: 'center', label: 'Middle center' },
                        { value: 'bottom', label: 'Bottom' },
                        ...(matchPositionPreset(resolveCaptionAnchor(style)) == null
                          ? [{ value: 'custom', label: 'Custom (dragged)' }] : []),
                      ]} />
                  </label>
                  <p className="muted tiny">
                    Tip: drag the caption directly on the video to place it anywhere.
                  </p>
                  <label className="props-field">
                    Animation
                    <PremiumSelect ariaLabel="Caption animation" variant="inspector" value={style.animation}
                      onChange={(animation) => applyDisplay({ animation })}
                      options={[
                        { value: 'none', label: 'None' },
                        { value: 'fade', label: 'Fade' },
                        { value: 'pop', label: 'Pop' },
                        { value: 'slideUp', label: 'Slide up' },
                        { value: 'typewriter', label: 'Typewriter' },
                        { value: 'bounce', label: 'Bounce' },
                      ]} />
                  </label>
                </div>
                {isKineticTemplate(style.template) && (
                  <div className="props-section">
                    <h4 className="props-heading">Kinetic</h4>
                    <label className="props-field props-toggle">
                      <span>Text behind person</span>
                      <input
                        type="checkbox"
                        checked={!!style.behindPerson}
                        disabled={!!clipProject}
                        title={clipProject ? 'Not available for clips' : undefined}
                        onChange={(e) => void toggleBehindPerson(e.target.checked)}
                      />
                    </label>
                    {/* Building the matte takes about a minute a clip, and
                        without a bar it reads as a hang. Same widget the
                        export uses, so the two feel like one thing. */}
                    {matteBusy && (
                      <div className="export-progress">
                        <div className="progress-bar thin">
                          <div style={{ width: `${matteBusy === 'queued' ? 0 : masksPercent}%` }} />
                        </div>
                        <span className="muted tiny">
                          {matteBusy === 'queued'
                            ? 'Preparing the person matte - queued…'
                            : `Preparing the person matte… ${masksPercent}%${matteEtaLabel}`}
                        </span>
                      </div>
                    )}
                    {!matteBusy && <p className="muted tiny">{masksHint}</p>}
                    <p className="muted tiny">
                      This sets the default for every phrase. Each row in the Phrases list has its
                      own Behind/Front button, so you can send just one phrase behind the speaker
                      without turning it on everywhere.
                    </p>
                    {style.template === 'blockbuster' && (
                      <>
                    <h4 className="props-heading">Blockbuster</h4>
                    <label className="props-field">
                      <span>
                        Glow <span className="gold-value">{Math.round(kineticParam('glow') * 100)}%</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={200}
                        step={5}
                        value={Math.round(kineticParam('glow') * 100)}
                        onChange={(e) => setKineticParams({ glow: Number(e.target.value) / 100 })}
                      />
                    </label>
                    <label className="props-field">
                      <span>
                        Letter spacing{' '}
                        <span className="gold-value">{Math.round(kineticParam('letterSpacing') * 100)}</span>
                      </span>
                      <input
                        type="range"
                        min={-5}
                        max={30}
                        step={1}
                        value={Math.round(kineticParam('letterSpacing') * 100)}
                        onChange={(e) =>
                          setKineticParams({ letterSpacing: Number(e.target.value) / 100 })
                        }
                      />
                    </label>
                    <label className="props-field">
                      <span>
                        Tilt <span className="gold-value">{kineticParam('tilt')}°</span>
                      </span>
                      <input
                        type="range"
                        min={-20}
                        max={20}
                        step={0.5}
                        value={kineticParam('tilt')}
                        onChange={(e) => setKineticParams({ tilt: Number(e.target.value) })}
                      />
                    </label>
                    <label className="props-field">
                      <span>
                        Script size{' '}
                        <span className="gold-value">{Math.round(kineticParam('scriptScale') * 100)}%</span>
                      </span>
                      <input
                        type="range"
                        min={50}
                        max={200}
                        step={5}
                        value={Math.round(kineticParam('scriptScale') * 100)}
                        onChange={(e) =>
                          setKineticParams({ scriptScale: Number(e.target.value) / 100 })
                        }
                      />
                    </label>
                    <button type="button" className="btn ghost full" onClick={() => setKineticParams(null)}>
                      Reset to template
                    </button>
                    <p className="muted tiny">
                      Color sets the script line; Highlight color sets the heading and its glow.
                    </p>
                      </>
                    )}
                  </div>
                )}
                <div className="props-section props-save-footer">
                  <button type="button" className="btn primary full" onClick={() => void saveStyle()}>
                    Save Style
                  </button>
                </div>
              </div>
            </>
          )}

          {panel === 'templates' && (
            <>
              <div className="panel-header">
                <h3>Templates</h3>
                <span className="panel-count">{templateCards.length}</span>
              </div>
              <div className="panel-scroll">
                <TemplateGallery cards={templateCards} appliedKey={appliedTemplateKey(style)} onApply={applyTemplate} />
              </div>
            </>
          )}

          {panel === 'media' && (
            <>
              <div className="panel-header">
                <h3>Media</h3>
              </div>
              <div className="panel-controls">
                <div className="media-card">
                  <div className="media-thumb">
                    <FilmStrip size={26} aria-hidden="true" />
                  </div>
                  <div>
                    <strong className="media-name">{projectName}</strong>
                    <p className="muted tiny">{duration ? `${formatClock(duration)} · source video` : 'Source video'}</p>
                  </div>
                </div>
                <p className="muted tiny">Secure stream - authenticated with your session token.</p>
              </div>
            </>
          )}

          {panel !== 'captions' && panel !== 'text' && panel !== 'media' && panel !== 'templates' && (
            <>
              <div className="panel-header">
                <h3>{RAIL_ITEMS.find((r) => r.id === panel)?.label}</h3>
              </div>
              <div className="panel-empty">
                <Sparkle size={34} aria-hidden="true" />
                <p>Coming soon</p>
                <span className="muted tiny">This tool is on the roadmap.</span>
              </div>
            </>
          )}
        </aside>
        )}
        </div>

        <div className="studio-main">
        {clipProject && (
          <div className="clip-project-strip" role="note">
            <span>
              Clip from <strong dir="auto">{clipProject.sourceName}</strong> — edited on its own; the original
              video isn’t changed.
            </span>
            <Link to={`/clips/${clipProject.sourceId}/${clipProject.clipId}`} className="btn ghost clip-project-back">
              Back to clips
            </Link>
          </div>
        )}
        <div className="studio-main-top">
        <main className={`studio-stage${fullscreen ? ' is-fullscreen' : ''}${fullscreen === 'page' ? ' is-page-fullscreen' : ''}`} ref={stageRef}>
          <div className="stage-canvas" ref={stageCanvasRef}>
          <div
            className="video-wrap"
            ref={videoWrapRef}
            style={{
              ...(wrapSize
                ? { width: wrapSize.w, height: wrapSize.h }
                : aspectNumber
                  ? {
                      aspectRatio: String(aspectNumber),
                      height: '100%',
                      width: 'auto',
                      maxWidth: '100%',
                    }
                  : { height: '100%', width: 'auto', maxWidth: '100%' }),
              ...(aspectNumber
                ? ({ ['--preview-ar']: String(aspectNumber) } as CSSProperties)
                : null),
            }}
          >
            <div className="video-filename-pill">
              <span className="video-filename-dot" />
              <span className="video-filename-name">{projectName}</span>
              <span className="video-filename-saved">· Saved</span>
            </div>
            <video
              ref={(el) => {
                realVideoRef.current = el;
                const win = clipWindowRef.current;
                videoRef.current = el && win ? clipClock(el, win) : el;
              }}
              playsInline
              // CORS-readable with the auth cookie, so the text-behind-person
              // preview can read its pixels (MediaPipe) without tainting the
              // canvas. The API already answers with credentialed CORS headers
              // for every route (cors({ credentials: true }) in server/index.ts).
              crossOrigin="use-credentials"
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onLoadedMetadata={(e) => {
                if (!duration && e.currentTarget.duration) setDuration(e.currentTarget.duration);
                if (e.currentTarget.videoWidth && e.currentTarget.videoHeight) {
                  setVideoDims(
                    preferDisplayDims(
                      {
                        w: e.currentTarget.videoWidth,
                        h: e.currentTarget.videoHeight,
                      },
                      savedVideoDims.current,
                    ),
                  );
                }
              }}
            />
            {clipProject?.framing.mode === 'layout' && (
              <canvas ref={layoutCanvasRef} className="clip-layout-canvas" aria-hidden="true" />
            )}
            {mediaProjectId && (
              <AuthenticatedVideo
                key={`${videoSourceKey}:${mediaProjectId}:${clipPart?.status === 'ready' ? clipPart.offset : 'whole'}`}
                id={mediaProjectId}
                file={clipPart?.status === 'ready' ? clipPart.file : undefined}
                videoRef={videoRef}
              />
            )}
            {clipPart && clipPart.status !== 'ready' && (
              <div className="warn-banner local-source-banner" role="status" aria-live="polite">
                <span>
                  {clipPart.status === 'error'
                    ? clipPart.error
                    : `Getting this clip’s part of the video… ${clipPart.percent}%`}
                </span>
                {clipPart.status === 'error' && (
                  <button type="button" className="btn" onClick={() => void loadClipPart()}>
                    Try again
                  </button>
                )}
              </div>
            )}
            {missingSource && (
              <div className="warn-banner local-source-banner" role="status">
                <span>
                  The original video file isn’t loaded. Locate it to preview and export this project.
                </span>
                <label className={`btn${locateBusy ? ' is-busy' : ''}`}>
                  {locateBusy ? 'Checking…' : 'Locate file'}
                  <input
                    type="file"
                    accept="video/*,.mp4,.mov,.mkv,.webm,.avi,.flv"
                    hidden
                    disabled={locateBusy}
                    onChange={(e) => {
                      const picked = e.target.files?.[0];
                      e.target.value = '';
                      if (picked) void locateOriginalFile(picked);
                    }}
                  />
                </label>
                {locateError && <span className="local-source-error">{locateError}</span>}
              </div>
            )}
            {(processing || busy === 'rebuild') && (
              <ProcessingOverlay
                stage={
                  processing
                    ? pipelineStage
                    : { current: 'translating', percent: rebuildPercent }
                }
              />
            )}
            {/* Captions size to the painted video frame, not pillarbox bars. */}
            <div
              className="video-caption-layer"
              ref={captionLayerRef}
              style={
                contentBox
                  ? {
                      left: contentBox.left,
                      top: contentBox.top,
                      width: contentBox.w,
                      height: contentBox.h,
                    }
                  : undefined
              }
            >
              {isKineticTemplate(style.template) ? (
                // Per-letter templates own the whole frame, so they replace the
                // DOM overlay entirely rather than rendering inside its box.
                // Word selection, drag-to-move and per-word styling do not
                // apply here — see KINETIC_TEMPLATES.md.
                <KineticCaptionLayer
                  captions={displayCaptions}
                  videoRef={videoRef}
                  template={style.template}
                  color={style.color}
                  highlightColor={style.highlightColor}
                  fontSize={style.fontSize}
                  params={style.kinetic}
                  behindPerson={!!style.behindPerson}
                  onChunkStyleCommit={handleChunkStyleCommit}
                  onChunkDelete={deleteDerivedChunk}
                />
              ) : (
                <CaptionOverlay
                  captions={displayCaptions}
                  videoRef={videoRef}
                  wrapRef={captionLayerRef}
                  style={style}
                  displayMode={style.displayMode}
                  selectedCaptionId={panel === 'captions' ? selectedId : null}
                  selectedWordIdx={selectedWordIdx}
                  onWordSelect={overlayWordSelect}
                  onWordDelete={deleteDerivedWord}
                  onSaveText={saveDerivedText}
                  onChunkStyleCommit={handleChunkStyleCommit}
                  onChunkDelete={deleteDerivedChunk}
                />
              )}
            </div>
          </div>
          {/* Phones: the selected caption's size/apply bar floats here, across
              the full stage width, instead of over the small video frame that
              clipped it (see ChunkSizeToolbar). */}
          <div className="chunk-bar-slot" />
          </div>

          <div className="player-bar">
            {/* Uncontrolled: the rAF loop writes value + fill directly to the DOM. */}
            <input
              ref={scrubberRef}
              className="scrubber"
              type="range"
              min={0}
              max={timelineDuration}
              step={0.01}
              defaultValue={0}
              onChange={(e) => seek(Number(e.target.value))}
              onPointerDown={() => {
                scrubberHeld.current = true;
              }}
              onPointerUp={() => {
                scrubberHeld.current = false;
              }}
              style={{
                background: `linear-gradient(90deg, var(--cf-accent, var(--gold)) 0%, var(--card-hover) 0%)`,
              }}
            />
            <div className="player-controls">
              <span className="player-time">
                <span className="gold-value" ref={clockRef}>
                  {formatClock(0)}
                </span>
                <span className="muted"> / {formatClock(timelineDuration)}</span>
              </span>
              <div className="player-group transport">
                <button type="button" className="player-btn" title="Back 5s (←)" onClick={() => skip(-5)}>
                  <CaretDoubleLeft size={18} weight="bold" aria-hidden="true" />
                </button>
                <button type="button" className="player-btn play" title="Play / Pause (Space)" onClick={togglePlay}>
                  {playing ? (
                    <Pause size={18} weight="fill" aria-hidden="true" />
                  ) : (
                    <Play size={18} weight="fill" aria-hidden="true" />
                  )}
                </button>
                <button type="button" className="player-btn" title="Forward 5s (→)" onClick={() => skip(5)}>
                  <CaretDoubleRight size={18} weight="bold" aria-hidden="true" />
                </button>
              </div>
              <div className="player-group">
                <PremiumSelect ariaLabel="Preview aspect ratio"
                  className="aspect-select"
                  title="Aspect ratio of the preview and exported video"
                  value={
                    style.aspectRatio && style.aspectRatio !== 'original'
                      ? style.aspectRatio
                      : DEFAULT_ASPECT
                  }
                  onChange={(aspectRatio) => {
                    if (clipProject) {
                      // A clip re-crops the original to the new frame; captions keep their proportion.
                      const cover = clipProject.framing.mode !== 'contain';
                      const k = clipFontFactor(aspectRatio, cover) / clipFontFactor(styleRef.current.aspectRatio, cover);
                      const fontSize = Math.max(12, Math.round(styleRef.current.fontSize * k * 100) / 100);
                      setStyle((s) => ({ ...s, aspectRatio, fontSize }));
                      void api.patch(`/projects/${id}/style`, { aspectRatio, fontSize });
                      return;
                    }
                    setStyle((s) => ({ ...s, aspectRatio }));
                    void api.patch(`/projects/${id}/style`, { aspectRatio });
                  }}
                  options={ASPECT_OPTIONS} />
                <button type="button" className="player-btn speed" title="Playback speed" onClick={cycleRate}>
                  {rate}x
                </button>
                <button type="button" className="player-btn" title="Mute" onClick={toggleMute}>
                  {muted || volume === 0 ? (
                    <SpeakerSlash size={18} aria-hidden="true" />
                  ) : (
                    <SpeakerHigh size={18} aria-hidden="true" />
                  )}
                </button>
                <input
                  className="volume"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => changeVolume(Number(e.target.value))}
                />
                <button
                  type="button"
                  className="player-btn"
                  title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                  aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                  aria-pressed={!!fullscreen}
                  onClick={toggleFullscreen}
                >
                  {fullscreen ? <CornersIn size={18} aria-hidden="true" /> : <CornersOut size={18} aria-hidden="true" />}
                </button>
              </div>
            </div>
          </div>
        </main>

        {/* Phrases: always-visible right panel */}
        <aside className="phrases-panel">
          <div className="panel-header">
            <h3>Phrases</h3>
            <span className="panel-count">{captions.length} items</span>
          </div>
          <div className="panel-list" ref={listRef}>
            <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
              {virtualizer.getVirtualItems().map((row) => {
                const c = captions[row.index];
                const words = c.text.split(/\s+/).filter(Boolean);
                const isSelected = Boolean(selectedId && selectedId === c._id);
                const wordSel = isSelected ? selectedWordIdx : null;
                const editingText = Boolean(phraseEditingId && phraseEditingId === c._id);
                return (
                  <div
                    key={c._id || row.index}
                    ref={virtualizer.measureElement}
                    data-index={row.index}
                    className={`caption-row ${row.index === highlightedCaptionIndex ? (isSelected && !playing ? 'selected' : 'active') : ''}`}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${row.start}px)`,
                    }}
                    onClick={() => {
                      setSelectedId(c._id || null);
                      setSelectedWordIdx(null);
                      seek(c.start);
                    }}
                  >
                    <div className="caption-meta">
                      <span className="caption-seq">#{c.sequence}</span>
                      <span className="time">
                        {formatClock(c.start)} → {formatClock(c.end)}
                      </span>
                      <span className="phrase-count">{words.length} words</span>
                      {isKineticTemplate(style.template) &&
                        (() => {
                          // Effective depth: the chunk's own choice, else the
                          // project default. Shown for every phrase regardless
                          // of that default — this button IS how you send one
                          // phrase behind the speaker.
                          const behind = c.behindPerson ?? !!style.behindPerson;
                          return (
                            <button
                              type="button"
                              className={`chunk-depth ${behind ? 'behind' : 'front'}`}
                              title={
                                behind
                                  ? 'This phrase is drawn BEHIND the speaker. Click to bring it in front.'
                                  : 'This phrase is drawn IN FRONT of the speaker. Click to send it behind.'
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!c._id) return;
                                // Explicit true/false, never null: with the
                                // project default off, "behind" has to mean
                                // behind rather than "inherit, i.e. front".
                                void setChunkBehindPerson(c._id, !behind);
                              }}
                            >
                              {behind ? '⬤ Behind' : '○ Front'}
                            </button>
                          );
                        })()}
                    </div>
                    {editingText ? (
                      <input
                        autoFocus
                        defaultValue={c.text}
                        onFocus={(e) => e.currentTarget.select()}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur();
                          if (e.key === 'Escape') {
                            e.currentTarget.value = c.text;
                            e.currentTarget.blur();
                          }
                        }}
                        onBlur={(e) => {
                          const text = e.target.value.trim();
                          setPhraseEditingId(null);
                          if (text && text !== c.text) void saveCaption(c, text);
                        }}
                      />
                    ) : (
                      <div className="phrase-words">
                        {words.map((w, i) => {
                          const role: WordRole = c.emphasis?.[i] ?? 'auto';
                          const ws = c.wordStyles?.[i];
                          return (
                            <button
                              key={`${i}-${w}`}
                              type="button"
                              className={`word-chip role-${role} ${wordSel === i ? 'selected' : ''}`}
                              style={ws?.color ? { color: ws.color } : undefined}
                              title="Click to style this word"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedId(c._id || null);
                                setSelectedWordIdx(wordSel === i ? null : i);
                                setPhrasePickerOpen(false);
                                seek(c.start);
                              }}
                            >
                              {role === 'hero' && <span className="word-chip-role">Hero</span>}
                              {role === 'small' && <span className="word-chip-role">Support</span>}
                              {w}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          {(() => {
            const dockCaption = captions.find((c) => c._id === selectedId);
            const dockWord =
              dockCaption && selectedWordIdx != null
                ? dockCaption.text.split(/\s+/).filter(Boolean)[selectedWordIdx]
                : null;
            if (!dockCaption || selectedWordIdx == null || dockWord == null) return null;
            const selRole: WordRole = dockCaption.emphasis?.[selectedWordIdx] ?? 'auto';
            return (
              <div className="phrase-dock">
                <div className="phrase-dock-head">
                  <div className="phrase-dock-title">
                    <span className="phrase-dock-label">Word</span>
                    <strong>{dockWord}</strong>
                    <span className="muted tiny">#{dockCaption.sequence}</span>
                  </div>
                  <button
                    type="button"
                    className="phrase-btn close"
                    title="Close"
                    onClick={() => {
                      setSelectedWordIdx(null);
                      setPhrasePickerOpen(false);
                    }}
                  >
                    ✕
                  </button>
                </div>
                <div className="phrase-actions">
                  <button
                    type="button"
                    className="phrase-btn"
                    title="Edit the caption text"
                    onClick={() => {
                      setPhraseEditingId(dockCaption._id || null);
                      setSelectedWordIdx(null);
                      setPhrasePickerOpen(false);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className={`phrase-btn role ${selRole === 'hero' ? 'active hero' : ''}`}
                    title="Make this word the big highlighted one"
                    onClick={() =>
                      void setWordRole(
                        dockCaption,
                        selectedWordIdx,
                        selRole === 'hero' ? 'auto' : 'hero',
                      )
                    }
                  >
                    Hero
                  </button>
                  <button
                    type="button"
                    className={`phrase-btn role ${selRole === 'small' ? 'active support' : ''}`}
                    title="Support - same large size as Hero, plain white (italic)"
                    onClick={() =>
                      void setWordRole(
                        dockCaption,
                        selectedWordIdx,
                        selRole === 'small' ? 'auto' : 'small',
                      )
                    }
                  >
                    Support
                  </button>
                  <button
                    type="button"
                    className={`phrase-btn role ${selRole === 'normal' ? 'active simple' : ''}`}
                    title="Keep this word plain"
                    onClick={() =>
                      void setWordRole(
                        dockCaption,
                        selectedWordIdx,
                        selRole === 'normal' ? 'auto' : 'normal',
                      )
                    }
                  >
                    Simple
                  </button>
                </div>
                <div className="phrase-tools">
                  <div className="word-tools-row">
                    <span className="word-tools-label">
                      Size{' '}
                      <span className="gold-value">
                        {dockCaption.wordStyles?.[selectedWordIdx]?.scale ?? 100}%
                      </span>
                    </span>
                    <input
                      type="range"
                      min={50}
                      max={250}
                      step={5}
                      value={dockCaption.wordStyles?.[selectedWordIdx]?.scale ?? 100}
                      onChange={(e) =>
                        setWordStyle(dockCaption, selectedWordIdx, {
                          scale: Number(e.target.value),
                        })
                      }
                    />
                  </div>
                  <div className="word-tools-row">
                    <span className="word-tools-label">Color</span>
                    <div className="word-swatches">
                      {WORD_COLOR_SWATCHES.map((color) => (
                        <button
                          key={color}
                          type="button"
                          className={`word-swatch ${
                            dockCaption.wordStyles?.[selectedWordIdx]?.color?.toUpperCase() ===
                            color
                              ? 'active'
                              : ''
                          }`}
                          style={{ background: color }}
                          title={color}
                          onClick={() => setWordStyle(dockCaption, selectedWordIdx, { color })}
                        />
                      ))}
                      <button
                        type="button"
                        className={`word-swatch custom ${phrasePickerOpen ? 'active' : ''}`}
                        title="Custom color"
                        onClick={() => setPhrasePickerOpen((v) => !v)}
                      >
                        +
                      </button>
                    </div>
                  </div>
                  {phrasePickerOpen && (
                    <HexColorPicker
                      className="word-color-picker"
                      color={dockCaption.wordStyles?.[selectedWordIdx]?.color || '#FFC43D'}
                      onChange={(color) => setWordStyle(dockCaption, selectedWordIdx, { color })}
                    />
                  )}
                  <div className="word-tools-row phrase-dock-footer">
                    <button
                      type="button"
                      className="phrase-btn"
                      title="Remove this word's custom size, color and role"
                      onClick={() => {
                        setWordStyle(dockCaption, selectedWordIdx, { scale: null, color: null });
                        if (selRole !== 'auto') {
                          void setWordRole(dockCaption, selectedWordIdx, 'auto');
                        }
                      }}
                    >
                      Clear word
                    </button>
                    <button
                      type="button"
                      className="phrase-btn"
                      title="Remove custom styles from every word in this caption"
                      onClick={() => {
                        setSelectedWordIdx(null);
                        setPhrasePickerOpen(false);
                        void resetWordRoles(dockCaption);
                      }}
                    >
                      Reset caption
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}
        </aside>
        </div>

      <footer className="studio-timeline">
        <div className="timeline-tools">
          <button
            type="button"
            className="timeline-add"
            onClick={addTimelineChunk}
            disabled={processing}
            title="Add a caption chunk at the playhead"
          >
            <span aria-hidden="true">+</span> Add chunk
          </button>
          <span className={`timeline-hint ${timelineNote ? 'is-note' : ''}`} role="status">
            {timelineNote || 'Drag a chunk to move it - double-click to edit'}
          </span>
        </div>
        <div className="timeline-scroll" ref={timelineScrollRef}>
          <div
            className="timeline-content"
            ref={timelineRef}
            style={{ width: Math.ceil(timelineDuration * pps) }}
          >
            <div className="timeline-ruler" onClick={seekFromTimeline}>
              {ruler.marks.map((t) => (
                <span key={t} className="ruler-mark" style={{ left: t * pps }}>
                  {formatClock(t).replace(/\.\d+$/, '')}
                </span>
              ))}
              <div className="playhead" ref={playheadRulerRef} style={{ left: 0 }} />
            </div>
            <div className="timeline-track" onClick={seekFromTimeline}>
              <TimelineBlocks
                captions={timelineCaptions}
                activeId={timelineActiveIdx >= 0 ? timelineCaptions[timelineActiveIdx]?._id : undefined}
                pps={pps}
                maxEnd={timelineDuration}
                contentRef={timelineRef}
                scrollerRef={timelineScrollRef}
                draggingRef={timelineDragging}
                editSourceId={timelineEditId}
                onEditOpened={clearTimelineEditId}
                onSeek={seek}
                onEdit={saveDerivedText}
                onMove={moveTimelineBlocks}
              />
              <div className="playhead tall" ref={playheadTrackRef} style={{ left: 0 }} />
            </div>
          </div>
        </div>
      </footer>
        </div>
      </div>

      {showExport && (
        <div className="modal-backdrop" onClick={closeExportModal}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Export Video</h3>
              <button type="button" className="modal-close" onClick={closeExportModal}>
                ✕
              </button>
            </div>

            <div className="modal-body">
              <label className="props-field">
                Resolution
                <PremiumSelect ariaLabel="Export resolution"
                  value={exportQuality}
                  onChange={(quality) => setExportQuality(quality as typeof exportQuality)}
                  disabled={exportStatus === 'rendering'}
                  options={[
                    { value: '720p', label: '720p - HD' },
                    { value: '1080p', label: '1080p - Full HD' },
                    { value: '2K', label: '2K - 1440p' },
                    ...(flags.export4kEnabled ? [{ value: '4K', label: '4K - 2160p' }] : []),
                  ]} />
              </label>
              <label className="props-field">
                Format
                <PremiumSelect ariaLabel="Export format"
                  value={exportFormat}
                  onChange={(format) => setExportFormat(format as typeof exportFormat)}
                  disabled={exportStatus === 'rendering'}
                  options={[
                    { value: 'mp4', label: 'MP4 (H.264) - recommended' },
                    { value: 'webm', label: 'WebM (VP9)' },
                  ]} />
              </label>
              <label className="props-field">
                Frame rate
                <PremiumSelect ariaLabel="Export frame rate"
                  value={exportFrameRate}
                  onChange={(frameRate) => setExportFrameRate(frameRate as typeof exportFrameRate)}
                  disabled={exportStatus === 'rendering'}
                  options={[
                    { value: 'fast', label: '30 FPS - Faster Export' },
                    { value: 'original', label: '60 FPS - Slower Export' },
                  ]} />
              </label>
              <p className="muted tiny">
                Captions are burned into the video with your current template and word styles.
              </p>

              {/* The matte has to finish before an export with text-behind-person
                  can run. Showing its progress HERE is the point: this is where
                  someone waits, and a bare "still being prepared" gives no idea
                  whether that means seconds or an hour. */}
              {matteBusy && exportStatus !== 'rendering' && (
                <div className="export-progress">
                  <div className="progress-bar thin">
                    <div style={{ width: `${matteBusy === 'queued' ? 0 : masksPercent}%` }} />
                  </div>
                  <span className="muted tiny">
                    {matteBusy === 'queued'
                      ? 'Preparing the person matte - queued…'
                      : `Preparing the person matte… ${masksPercent}%${matteEtaLabel}. Export once it finishes.`}
                  </span>
                </div>
              )}

              {exportStatus === 'rendering' && (
                <div className="export-progress">
                  <div className="progress-bar">
                    <div style={{ width: `${exportPercent}%` }} />
                  </div>
                  <span className="muted tiny">
                    {exportWhere === 'server' && !exportDetail
                      ? `Rendering… ${exportPercent}%`
                      : exportDetail || (exportWhere ? `Rendering… ${exportPercent}%` : 'Preparing…')}
                  </span>
                </div>
              )}

              {exportStatus === 'error' && <div className="error-banner">{exportError}</div>}

              {/* The render still succeeded — a note, not a failure. */}
              {exportWarning && exportStatus !== 'error' && (
                <div className="warn-banner">{exportWarning}</div>
              )}

              {exportStatus === 'done' && (
                <div className="export-done">
                  <span className="gold-value">Render complete!</span>
                  <span className="muted tiny">
                    {deviceResult
                      ? `Rendered in ${formatSeconds(deviceResult.renderMs / 1000)} · ${formatBytes(deviceResult.sizeBytes)} · also saved under Recent exports`
                      : 'Your video is ready.'}
                  </span>
                  <button
                    type="button"
                    className="btn primary full"
                    disabled={downloading}
                    onClick={() => void downloadVideo()}
                  >
                    {downloading ? 'Downloading…' : `Download ${exportQuality} ${exportFormat.toUpperCase()}`}
                  </button>
                  {savedAs && (
                    <span className="export-saved-path" title={`Downloads/${savedAs}`}>
                      Saved to <strong>Downloads</strong> › {savedAs}
                    </span>
                  )}
                  {downloadError && <div className="error-banner">{downloadError}</div>}
                </div>
              )}
            </div>

            <div className="modal-foot">
              <button
                type="button"
                className="btn ghost"
                onClick={closeExportModal}
              >
                {exportStatus === 'rendering' ? 'Cancel' : 'Close'}
              </button>
              <button
                type="button"
                className="btn export"
                disabled={exportStatus === 'rendering'}
                onClick={() => void startExport()}
              >
                {exportStatus === 'rendering'
                  ? `Rendering ${exportPercent}%`
                  : exportStatus === 'done'
                    ? 'Render Again'
                    : 'Start Export'}
              </button>
            </div>
          </div>
        </div>
      )}

      <PricingModal
        open={!!exportPlanError || pricingOpen}
        reason={exportPlanError}
        onClose={() => {
          setExportPlanError(null);
          setPricingOpen(false);
        }}
      />
    </div>
  );
}

/** Ids for captions made in the browser (a hand-added chunk, a block split off by a drag). */
function newTimelineCaptionId(): string {
  const unique =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `tl-${unique}`;
}

const WORD_COLOR_SWATCHES = [
  '#FFC43D',
  '#FFFFFF',
  '#FF5A5A',
  '#4EA3FF',
  '#2ECC71',
  '#C77DFF',
  '#FF9F45',
];

function AuthenticatedVideo({
  id,
  file,
  videoRef,
}: {
  id: string;
  /** Play this file instead of the project's video (a clip's part of a linked video). */
  file?: File;
  videoRef: React.RefObject<HTMLVideoElement | null>;
}) {
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !file) return;
    const url = URL.createObjectURL(file);
    v.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file, videoRef]);
  useEffect(() => {
    const v = videoRef.current;
    if (!v || file) return;
    const serverSrc = `${API_URL}/api/projects/${id}/video`;
    let cancelled = false;
    let objectUrl: string | null = null;
    // A source kept on this device (localMedia.ts / OPFS) plays straight from
    // disk — no streaming, no auth cookie, and it keeps working after the
    // server's copy is deleted. The server stream stays the fallback: projects
    // uploaded on another device, a cleared OPFS, or a codec this browser
    // cannot play (the server transcodes a preview for those — onPreviewReady).
    const streamFromServer = () => {
      if (!cancelled && v.src !== serverSrc) v.src = serverSrc;
    };
    const dropLocal = () => {
      v.removeEventListener('error', onLocalError);
      v.removeEventListener('loadedmetadata', onLocalMetadata);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    };
    const onLocalError = () => {
      // The file is here but this engine cannot open it — hand over.
      dropLocal();
      streamFromServer();
    };
    const onLocalMetadata = () => {
      // Metadata loaded but no decodable video track (HEVC without hardware
      // support plays audio only, silently, with videoWidth 0) — hand over.
      if (v.videoWidth === 0) onLocalError();
    };
    void getSourceFile(id)
      .then((file) => {
        if (cancelled) return;
        if (!file) return streamFromServer();
        objectUrl = URL.createObjectURL(file);
        v.addEventListener('error', onLocalError);
        v.addEventListener('loadedmetadata', onLocalMetadata);
        v.src = objectUrl;
      })
      .catch(streamFromServer);
    return () => {
      cancelled = true;
      dropLocal();
    };
  }, [id, file, videoRef]);
  return null;
}
