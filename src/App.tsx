import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ClipboardPaste,
  Download,
  Eraser,
  FolderCheck,
  FolderDown,
  FolderOpen,
  ListOrdered,
  Loader2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { EpisodeCollector } from './components/EpisodeCollector.tsx';
import {
  QueueItemRow,
  type ActiveItemTransfer,
  type DownloadState,
  type LocationSaveState,
} from './components/QueueItemRow.tsx';
import { getPlatformDisplayName } from './components/PlatformIcon.tsx';
import {
  downloadTicketWithProgress,
  fetchTicketAsFile,
  isLikelyIOS,
  pickSaveDirectory,
  registerBackgroundServiceWorker,
  requestScreenWakeLock,
  saveTicketToDirectory,
  saveTicketViaFilePicker,
  supportsDirectoryPicker,
  supportsFileShareSheet,
  supportsSaveFilePicker,
  triggerDirectBrowserDownload,
  type FileSystemDirectoryHandleLike,
  type TransferProgress,
} from './lib/deviceSave.ts';
import { parseApiResponse } from './lib/http.ts';
import {
  detectPlatformPreview,
  extractUrlsFromText,
  isCollectionOrProfileUrl,
} from './lib/urlDetection.ts';
import type { ExtractEpisodesResponse, Platform, ResolveBatchResponse, ResolvedVideo } from './types.ts';

type QualityPreference = 'hd' | 'sd' | 'audio';
type PlatformFilter = 'all' | Platform;
type WorkspaceMode = 'downloader' | 'episodes';

type StoredVideo = ResolvedVideo & { resolvedAt?: number };

const WORKSPACE_STORAGE_KEY = 'velosave_workspace_v1';
const PENDING_RESOLVE_KEY = 'velosave_pending_resolve_v1';
const TICKET_SAFE_AGE_MS = 25 * 60 * 1000;

interface SavedWorkspace {
  rawInput: string;
  queue: StoredVideo[];
  selectedFormats: Record<string, string>;
  downloadStates: Record<string, DownloadState>;
  qualityPref: QualityPreference;
  backgroundDownloadMode: boolean;
}

function loadSavedWorkspace(): SavedWorkspace {
  const fallback: SavedWorkspace = {
    rawInput: '',
    queue: [],
    selectedFormats: {},
    downloadStates: {},
    qualityPref: 'hd',
    backgroundDownloadMode: true,
  };
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SavedWorkspace>;
    const now = Date.now();
    const validQueue = Array.isArray(parsed.queue)
      ? parsed.queue.filter(
          (item) =>
            item &&
            typeof item.id === 'string' &&
            (!item.resolvedAt || now - item.resolvedAt < TICKET_SAFE_AGE_MS)
        )
      : [];
    const validIds = new Set(validQueue.map((item) => item.id));
    const selectedFormats: Record<string, string> = {};
    if (parsed.selectedFormats && typeof parsed.selectedFormats === 'object') {
      for (const [k, v] of Object.entries(parsed.selectedFormats)) {
        if (validIds.has(k) && typeof v === 'string') {
          selectedFormats[k] = v;
        }
      }
    }
    const downloadStates: Record<string, DownloadState> = {};
    if (parsed.downloadStates && typeof parsed.downloadStates === 'object') {
      for (const [k, v] of Object.entries(parsed.downloadStates)) {
        if (validIds.has(k) && (v === 'done' || v === 'background')) {
          downloadStates[k] = v;
        }
      }
    }
    return {
      rawInput: typeof parsed.rawInput === 'string' ? parsed.rawInput : '',
      queue: validQueue,
      selectedFormats,
      downloadStates,
      qualityPref:
        parsed.qualityPref === 'sd' || parsed.qualityPref === 'audio' ? parsed.qualityPref : 'hd',
      backgroundDownloadMode:
        typeof parsed.backgroundDownloadMode === 'boolean' ? parsed.backgroundDownloadMode : true,
    };
  } catch {
    return fallback;
  }
}

function readPendingResolveUrls(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(PENDING_RESOLVE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((u): u is string => typeof u === 'string' && u.length > 0)
      : [];
  } catch {
    return [];
  }
}

function writePendingResolveUrls(urls: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (urls.length === 0) {
      window.localStorage.removeItem(PENDING_RESOLVE_KEY);
    } else {
      window.localStorage.setItem(PENDING_RESOLVE_KEY, JSON.stringify(urls));
    }
  } catch {
    // Ignore storage quota errors
  }
}

function pickPreferredTicketId(item: ResolvedVideo, pref: QualityPreference): string {
  if (item.formats.length === 0) return '';
  if (pref === 'audio') {
    const audio = item.formats.find(
      (f) => f.quality.toLowerCase() === 'audio' || f.ext === 'mp3' || f.ext === 'm4a'
    );
    if (audio) return audio.ticketId;
  }
  if (pref === 'sd') {
    const sd = item.formats.find(
      (f) =>
        f.quality.toLowerCase() === 'sd' ||
        f.quality.includes('480') ||
        f.quality.includes('360')
    );
    if (sd) return sd.ticketId;
  }
  return item.formats[0].ticketId;
}

function formatSecLabel(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0.0s';
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${mins}m ${rem}s`;
  }
  return `${sec.toFixed(1)}s`;
}

export default function App() {
  const initialWorkspace = useMemo(() => loadSavedWorkspace(), []);
  const [rawInput, setRawInput] = useState(initialWorkspace.rawInput);
  const [queue, setQueue] = useState<StoredVideo[]>(initialWorkspace.queue);
  const [selectedFormats, setSelectedFormats] = useState<Record<string, string>>(
    initialWorkspace.selectedFormats
  );
  const [downloadStates, setDownloadStates] = useState<Record<string, DownloadState>>(
    initialWorkspace.downloadStates
  );
  const [locationSaveStates, setLocationSaveStates] = useState<Record<string, LocationSaveState>>({});
  const [activeTransfers, setActiveTransfers] = useState<Record<string, ActiveItemTransfer>>({});
  const [savedDirHandle, setSavedDirHandle] = useState<FileSystemDirectoryHandleLike | null>(null);
  const [qualityPref, setQualityPref] = useState<QualityPreference>(initialWorkspace.qualityPref);
  const [backgroundDownloadMode, setBackgroundDownloadMode] = useState<boolean>(
    initialWorkspace.backgroundDownloadMode
  );
  const [activeFilter, setActiveFilter] = useState<PlatformFilter>('all');
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('downloader');
  const [isExpandingProfile, setIsExpandingProfile] = useState(false);
  const [isResolving, setIsResolving] = useState(false);
  const [resolveProgress, setResolveProgress] = useState<{
    done: number;
    total: number;
    startedAt: number;
  } | null>(null);
  const [isBatchDownloading, setIsBatchDownloading] = useState(false);
  const [batchDownloadProgress, setBatchDownloadProgress] = useState<{
    completed: number;
    total: number;
    currentItemId: string | null;
    startedAt: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => performance.now());
  const [bannerNotice, setBannerNotice] = useState<{ type: 'error' | 'info'; text: string } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const preparedFilesRef = useRef<Map<string, File>>(new Map());
  const resumedPendingRef = useRef(false);

  const hasActiveWork =
    isExpandingProfile || isResolving || isBatchDownloading || Object.keys(activeTransfers).length > 0;

  useEffect(() => {
    void registerBackgroundServiceWorker();
  }, []);

  useEffect(() => {
    try {
      const payload: SavedWorkspace = {
        rawInput,
        queue,
        selectedFormats,
        downloadStates,
        qualityPref,
        backgroundDownloadMode,
      };
      window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors
    }
  }, [rawInput, queue, selectedFormats, downloadStates, qualityPref, backgroundDownloadMode]);

  useEffect(() => {
    if (!hasActiveWork) return;
    setNowMs(performance.now());
    const timer = window.setInterval(() => {
      setNowMs(performance.now());
    }, 150);
    let releaseWakeLock: (() => void) | null = null;
    void requestScreenWakeLock().then((release) => {
      releaseWakeLock = release;
    });
    return () => {
      window.clearInterval(timer);
      releaseWakeLock?.();
    };
  }, [hasActiveWork]);

  const canPickFolder = useMemo(() => supportsDirectoryPicker(), []);
  const locationActionMode = useMemo<'picker' | 'share' | 'none'>(() => {
    if (supportsFileShareSheet()) return 'share';
    if (supportsSaveFilePicker()) return 'picker';
    return 'none';
  }, []);

  const detectedUrls = useMemo(() => extractUrlsFromText(rawInput), [rawInput]);

  const detectedPlatformSummary = useMemo(() => {
    const counts: Record<Platform, number> = {
      youtube: 0,
      facebook: 0,
      tiktok: 0,
      douyin: 0,
    };
    for (const u of detectedUrls) {
      const p = detectPlatformPreview(u);
      if (p) counts[p] += 1;
    }
    return counts;
  }, [detectedUrls]);

  const readyItems = useMemo(
    () => queue.filter((item) => item.status === 'ready' && item.formats.length > 0),
    [queue]
  );

  const filteredQueue = useMemo(() => {
    if (activeFilter === 'all') return queue;
    return queue.filter((item) => item.platform === activeFilter);
  }, [queue, activeFilter]);

  const handleChooseFolder = async () => {
    setBannerNotice(null);
    try {
      const handle = await pickSaveDirectory();
      if (handle) {
        setSavedDirHandle(handle);
        setBannerNotice({
          type: 'info',
          text: `បានជ្រើសរើសទីតាំងរក្សាទុក Folder «${handle.name}» រួចរាល់។ រាល់ការទាញយកនឹងរក្សាទុកចូលទីតាំងនេះដោយផ្ទាល់។`,
        });
      }
    } catch {
      setBannerNotice({
        type: 'error',
        text: 'កម្មវិធីរុករកមិនអនុញ្ញាតឱ្យជ្រើសរើស Folder ទេ — អ្នកអាចប្រើប៊ូតុងទាញយកផ្ទាល់ ឬ «រើសទីតាំងទុក» លើវីដេអូនីមួយៗ។',
      });
    }
  };

  const handlePasteClipboard = async () => {
    setBannerNotice(null);
    try {
      if (!navigator.clipboard?.readText) {
        textareaRef.current?.focus();
        setBannerNotice({
          type: 'info',
          text: 'សូមចុចឱ្យជាប់ក្នុងប្រអប់ខាងក្រោម ដើម្បីបិទភ្ជាប់ (Paste) តំណភ្ជាប់របស់អ្នក។',
        });
        return;
      }
      const clipText = (await navigator.clipboard.readText()).trim();
      if (!clipText) {
        textareaRef.current?.focus();
        setBannerNotice({
          type: 'info',
          text: 'Clipboard ទទេ — សូមចម្លងតំណភ្ជាប់វីដេអូជាមុនសិន។',
        });
        return;
      }
      setRawInput((prev) => {
        const cleanPrev = prev.trim();
        if (!cleanPrev) return clipText;
        return `${cleanPrev}\n${clipText}`;
      });
      textareaRef.current?.focus();
    } catch {
      textareaRef.current?.focus();
      setBannerNotice({
        type: 'info',
        text: 'កម្មវិធីរុករកមិនអនុញ្ញាតឱ្យអាន Clipboard ស្វ័យប្រវត្តិទេ — សូមចុច Paste ដោយផ្ទាល់ក្នុងប្រអប់អត្ថបទ។',
      });
    }
  };

  const appendResolvedVideos = (items: ResolvedVideo[]) => {
    if (items.length === 0) return;
    const resolvedAt = Date.now();
    const stampedItems: StoredVideo[] = items.map((item) => ({
      ...item,
      resolvedAt,
    }));

    setQueue((prev) => {
      const existingUrls = new Set(prev.map((p) => p.sourceUrl));
      const fresh = stampedItems.filter((item) => !existingUrls.has(item.sourceUrl));
      return [...prev, ...fresh];
    });

    setSelectedFormats((prev) => {
      const next = { ...prev };
      for (const item of stampedItems) {
        if (item.status === 'ready' && item.formats.length > 0) {
          next[item.id] = pickPreferredTicketId(item, qualityPref);
        }
      }
      return next;
    });
  };

  const resolveUrlsInChunks = async (urlsToResolve: string[], clearInputOnSuccess: boolean) => {
    if (urlsToResolve.length === 0) return;
    const startedAt = performance.now();
    setNowMs(startedAt);
    setIsResolving(true);
    setResolveProgress({ done: 0, total: urlsToResolve.length, startedAt });
    const CHUNK_SIZE = 8;
    let resolvedCount = 0;

    writePendingResolveUrls(urlsToResolve);

    try {
      for (let i = 0; i < urlsToResolve.length; i += CHUNK_SIZE) {
        const chunk = urlsToResolve.slice(i, i + CHUNK_SIZE);
        const response = await fetch('/api/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            urls: chunk,
            brandPrefix: 'VeloSave',
            includeTitle: true,
          }),
        });

        const parsed = await parseApiResponse<ResolveBatchResponse>(
          response,
          'មិនអាចវិភាគតំណភ្ជាប់បានទេ សូមព្យាយាមម្តងទៀត។'
        );
        if (!parsed.ok || !parsed.data || !Array.isArray(parsed.data.items)) {
          writePendingResolveUrls([]);
          setBannerNotice({
            type: 'error',
            text: parsed.errorMessage || 'មិនអាចវិភាគតំណភ្ជាប់បានទេ សូមព្យាយាមម្តងទៀត។',
          });
          return;
        }
        const payload = parsed.data;

        appendResolvedVideos(payload.items);

        resolvedCount += chunk.length;
        writePendingResolveUrls(urlsToResolve.slice(i + CHUNK_SIZE));
        setResolveProgress({ done: resolvedCount, total: urlsToResolve.length, startedAt });
      }

      writePendingResolveUrls([]);
      if (clearInputOnSuccess) {
        setRawInput('');
      }
      setActiveFilter('all');
    } catch {
      setBannerNotice({
        type: 'error',
        text: 'ការភ្ជាប់ទៅម៉ាស៊ីនមេមានបញ្ហា សូមពិនិត្យអ៊ីនធឺណិតរបស់អ្នក។',
      });
    } finally {
      setIsResolving(false);
      setResolveProgress(null);
    }
  };

  useEffect(() => {
    if (resumedPendingRef.current) return;
    resumedPendingRef.current = true;
    const pending = readPendingResolveUrls();
    if (pending.length > 0) {
      void resolveUrlsInChunks(pending, false);
    }
  });

  const handleResolveBatch = async () => {
    setBannerNotice(null);
    if (detectedUrls.length === 0) {
      setBannerNotice({
        type: 'error',
        text: 'សូមបញ្ចូលតំណភ្ជាប់វីដេអូ ឬតំណ Profile YouTube, Facebook, TikTok ឬ Douyin យ៉ាងតិចមួយ។',
      });
      textareaRef.current?.focus();
      return;
    }

    const collectionUrls = detectedUrls.filter((u) => isCollectionOrProfileUrl(u));
    const directVideoUrls = detectedUrls.filter((u) => !isCollectionOrProfileUrl(u));

    if (collectionUrls.length === 0) {
      await resolveUrlsInChunks(directVideoUrls, true);
      return;
    }

    setIsExpandingProfile(true);
    setBannerNotice({
      type: 'info',
      text: 'កំពុងប្រមូលវីដេអូទាំងអស់ពី Profile / Playlist (Unlimited)... សូមរង់ចាំបន្តិច។',
    });

    const expandedUrls: string[] = [...directVideoUrls];
    const seenExpanded = new Set(expandedUrls);
    const expandedTitles: string[] = [];
    const preResolvedMap = new Map<string, ResolvedVideo>();
    let firstExpandError: string | null = null;

    try {
      for (const profileUrl of collectionUrls) {
        try {
          const res = await fetch('/api/episodes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: profileUrl }),
          });
          const parsed = await parseApiResponse<ExtractEpisodesResponse>(
            res,
            'មិនអាចទាញបញ្ជីវីដេអូពី Profile នេះបានទេ។'
          );
          if (!parsed.ok || !parsed.data || !Array.isArray(parsed.data.episodes)) {
            if (!firstExpandError) {
              firstExpandError =
                parsed.errorMessage || 'មិនអាចទាញបញ្ជីវីដេអូពី Profile នេះបានទេ។';
            }
            continue;
          }
          const data = parsed.data;
          if (data.seriesTitle) {
            expandedTitles.push(data.seriesTitle);
          }
          for (const ep of data.episodes) {
            if (ep.url && !seenExpanded.has(ep.url)) {
              seenExpanded.add(ep.url);
              expandedUrls.push(ep.url);
            }
            if (ep.resolvedVideo && ep.resolvedVideo.status === 'ready') {
              preResolvedMap.set(ep.url, ep.resolvedVideo);
            }
          }
        } catch {
          if (!firstExpandError) {
            firstExpandError = 'ការភ្ជាប់ទៅម៉ាស៊ីនមេមានបញ្ហា ខណៈកំពុងប្រមូលតំណពី Profile។';
          }
        }
      }
    } finally {
      setIsExpandingProfile(false);
    }

    if (expandedUrls.length === 0) {
      setBannerNotice({
        type: 'error',
        text: firstExpandError || 'រកមិនឃើញវីដេអូនៅក្នុង Profile / Playlist នេះទេ។',
      });
      return;
    }

    const preResolvedItems = expandedUrls
      .map((u) => preResolvedMap.get(u))
      .filter((v): v is ResolvedVideo => Boolean(v));
    const remainingUrls = expandedUrls.filter((u) => !preResolvedMap.has(u));

    if (preResolvedItems.length > 0) {
      appendResolvedVideos(preResolvedItems);
      setActiveFilter('all');
    }

    if (remainingUrls.length > 0) {
      setRawInput(remainingUrls.join('\n'));
      setBannerNotice({
        type: 'info',
        text: `ប្រមូលបាន ${expandedUrls.length} វីដេអូ${
          expandedTitles.length > 0 ? ` ពី «${expandedTitles[0]}»` : ''
        } — កំពុងរៀបចំសម្រាប់ទាញយកទាំងអស់...`,
      });
      await resolveUrlsInChunks(remainingUrls, true);
    } else {
      setRawInput('');
    }

    setBannerNotice((prev) =>
      prev?.type === 'error'
        ? prev
        : {
            type: 'info',
            text: `បានរៀបចំ ${expandedUrls.length} វីដេអូ${
              expandedTitles.length > 0 ? ` ពី «${expandedTitles[0]}»` : ''
            } រួចរាល់ — ចុច «ទាញយកទាំងអស់» ខាងក្រោមដើម្បីរក្សាទុក។`,
          }
    );
  };

  const handleReceiveSeriesLinks = (
    urls: string[],
    options?: {
      autoResolve?: boolean;
      seriesTitle?: string;
      resolvedVideos?: ResolvedVideo[];
    }
  ) => {
    if (urls.length === 0) return;
    setWorkspaceMode('downloader');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    const preResolvedMap = new Map<string, ResolvedVideo>();
    if (options?.resolvedVideos) {
      for (const item of options.resolvedVideos) {
        if (item && item.status === 'ready') {
          preResolvedMap.set(item.sourceUrl, item);
        }
      }
    }

    if (options?.autoResolve) {
      const preResolvedItems = urls
        .map((u) => preResolvedMap.get(u))
        .filter((v): v is ResolvedVideo => Boolean(v));
      const remainingUrls = urls.filter((u) => !preResolvedMap.has(u));

      if (preResolvedItems.length > 0) {
        appendResolvedVideos(preResolvedItems);
        setActiveFilter('all');
      }

      if (remainingUrls.length === 0) {
        setRawInput('');
        setBannerNotice({
          type: 'info',
          text: `បានរៀបចំ ${urls.length} វីដេអូ${
            options.seriesTitle ? ` ពី «${options.seriesTitle}»` : ''
          } រួចរាល់ — ចុច «ទាញយកទាំងអស់» ខាងក្រោមដើម្បីរក្សាទុក។`,
        });
        return;
      }

      setRawInput(remainingUrls.join('\n'));
      setBannerNotice({
        type: 'info',
        text: `បានប្រមូល ${urls.length} វីដេអូ${
          options.seriesTitle ? ` ពី «${options.seriesTitle}»` : ''
        } — កំពុងរៀបចំទាញយកទាំងអស់ដោយស្វ័យប្រវត្តិ...`,
      });
      void resolveUrlsInChunks(remainingUrls, true).then(() => {
        setBannerNotice((prev) =>
          prev?.type === 'error'
            ? prev
            : {
                type: 'info',
                text: `បានរៀបចំ ${urls.length} វីដេអូ${
                  options.seriesTitle ? ` ពី «${options.seriesTitle}»` : ''
                } រួចរាល់ — ចុច «ទាញយកទាំងអស់» ខាងក្រោមដើម្បីរក្សាទុក។`,
              }
        );
      });
      return;
    }

    setRawInput(urls.join('\n'));
    setBannerNotice({
      type: 'info',
      text: `បានបញ្ចូលតំណ ${urls.length} ភាគតាមលំដាប់រួចរាល់ — សូមចុច «វិភាគ និងរៀបចំទាញយក» ដើម្បីទាញយក។`,
    });
  };

  const handlePreferenceChange = (pref: QualityPreference) => {
    setQualityPref(pref);
    setSelectedFormats((prev) => {
      const next = { ...prev };
      for (const item of queue) {
        if (item.status === 'ready' && item.formats.length > 0) {
          next[item.id] = pickPreferredTicketId(item, pref);
        }
      }
      return next;
    });
  };

  const updateTransferProgress = (
    itemId: string,
    mode: 'download' | 'location',
    progress: TransferProgress
  ) => {
    setActiveTransfers((prev) => ({
      ...prev,
      [itemId]: {
        mode,
        startedAt: prev[itemId]?.startedAt ?? performance.now(),
        progress,
      },
    }));
  };

  const clearTransfer = (itemId: string) => {
    setActiveTransfers((prev) => {
      if (!(itemId in prev)) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  };

  const handleDownloadSingle = async (item: ResolvedVideo, ticketId: string) => {
    const fmt = item.formats.find((f) => f.ticketId === ticketId) ?? item.formats[0];
    if (!fmt) return;

    if (savedDirHandle) {
      const startedAt = performance.now();
      setNowMs(startedAt);
      setDownloadStates((prev) => ({ ...prev, [item.id]: 'downloading' }));
      setActiveTransfers((prev) => ({
        ...prev,
        [item.id]: { mode: 'download', startedAt, progress: null },
      }));
      try {
        await saveTicketToDirectory(savedDirHandle, fmt.ticketId, fmt.filename, (progress) =>
          updateTransferProgress(item.id, 'download', progress)
        );
        setDownloadStates((prev) => ({ ...prev, [item.id]: 'done' }));
        return;
      } catch {
        setBannerNotice({
          type: 'error',
          text: `មិនអាចរក្សាទុកចូល Folder «${savedDirHandle.name}» បានទេ — កំពុងប្តូរទៅទាញយកធម្មតា។`,
        });
      } finally {
        clearTransfer(item.id);
      }
    }

    if (backgroundDownloadMode || isLikelyIOS()) {
      triggerDirectBrowserDownload(fmt.ticketId, fmt.filename);
      setDownloadStates((prev) => ({ ...prev, [item.id]: 'background' }));
      return;
    }

    const startedAt = performance.now();
    setNowMs(startedAt);
    setDownloadStates((prev) => ({ ...prev, [item.id]: 'downloading' }));
    setActiveTransfers((prev) => ({
      ...prev,
      [item.id]: { mode: 'download', startedAt, progress: null },
    }));

    try {
      await downloadTicketWithProgress(fmt.ticketId, fmt.filename, (progress) =>
        updateTransferProgress(item.id, 'download', progress)
      );
      setDownloadStates((prev) => ({ ...prev, [item.id]: 'done' }));
    } catch {
      triggerDirectBrowserDownload(fmt.ticketId, fmt.filename);
      setDownloadStates((prev) => ({ ...prev, [item.id]: 'background' }));
    } finally {
      clearTransfer(item.id);
    }
  };

  const handleSaveToChosenLocation = async (item: ResolvedVideo, ticketId: string) => {
    const fmt = item.formats.find((f) => f.ticketId === ticketId) ?? item.formats[0];
    if (!fmt) return;

    // Mobile Web Share Sheet (Photos / Gallery / Files / Any Folder)
    if (locationActionMode === 'share') {
      const cacheKey = `${item.id}:${fmt.ticketId}`;
      const cachedFile = preparedFilesRef.current.get(cacheKey);

      if (cachedFile && navigator.share) {
        try {
          if (navigator.canShare && navigator.canShare({ files: [cachedFile] })) {
            await navigator.share({ files: [cachedFile], title: item.title });
            setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'done' }));
            return;
          }
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') return;
        }
        triggerDirectBrowserDownload(fmt.ticketId, fmt.filename);
        setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'done' }));
        return;
      }

      const startedAt = performance.now();
      setNowMs(startedAt);
      setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'preparing' }));
      setActiveTransfers((prev) => ({
        ...prev,
        [item.id]: { mode: 'location', startedAt, progress: null },
      }));

      try {
        const file = await fetchTicketAsFile(fmt.ticketId, fmt.filename, fmt.ext, (progress) =>
          updateTransferProgress(item.id, 'location', progress)
        );
        preparedFilesRef.current.set(cacheKey, file);
        clearTransfer(item.id);

        if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
          try {
            await navigator.share({ files: [file], title: item.title });
            setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'done' }));
            return;
          } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') {
              setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'readyToPick' }));
              return;
            }
            if (err instanceof Error && err.name === 'NotAllowedError') {
              setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'readyToPick' }));
              setBannerNotice({
                type: 'info',
                text: 'ឯកសារត្រៀមរួចរាល់ — សូមចុច «ចុចដើម្បីរើសទីតាំង» ម្តងទៀតដើម្បីរក្សាទុកចូល Photos ឬ Folder។',
              });
              return;
            }
          }
        }

        triggerDirectBrowserDownload(fmt.ticketId, fmt.filename);
        setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'done' }));
      } catch {
        clearTransfer(item.id);
        setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'idle' }));
        setBannerNotice({
          type: 'error',
          text: 'មិនអាចរៀបចំឯកសារសម្រាប់ជ្រើសទីតាំងបានទេ សូមចុច «ទាញយកចូលទូរស័ព្ទ»។',
        });
      }
      return;
    }

    // Desktop File System Save As Picker
    if (locationActionMode === 'picker') {
      setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'preparing' }));
      try {
        const result = await saveTicketViaFilePicker(fmt.ticketId, fmt.filename, fmt.ext, (progress) =>
          updateTransferProgress(item.id, 'location', progress)
        );
        setLocationSaveStates((prev) => ({
          ...prev,
          [item.id]: result === 'saved' ? 'done' : 'idle',
        }));
      } catch {
        setLocationSaveStates((prev) => ({ ...prev, [item.id]: 'idle' }));
        setBannerNotice({
          type: 'error',
          text: 'មិនអាចរក្សាទុកទៅទីតាំងជ្រើសរើសបានទេ សូមសាកល្បងប្រើ «ទាញយកចូលទូរស័ព្ទ»។',
        });
      } finally {
        clearTransfer(item.id);
      }
    }
  };

  const handleDownloadAll = async () => {
    if (readyItems.length === 0 || isBatchDownloading) return;
    const batchStartedAt = performance.now();
    setNowMs(batchStartedAt);
    setIsBatchDownloading(true);
    setBatchDownloadProgress({
      completed: 0,
      total: readyItems.length,
      currentItemId: null,
      startedAt: batchStartedAt,
    });

    try {
      for (let i = 0; i < readyItems.length; i += 1) {
        const item = readyItems[i];
        const ticketId = selectedFormats[item.id] || item.formats[0]?.ticketId;
        if (!ticketId) continue;

        const fmt = item.formats.find((f) => f.ticketId === ticketId) ?? item.formats[0];
        if (!fmt) continue;

        setBatchDownloadProgress({
          completed: i,
          total: readyItems.length,
          currentItemId: item.id,
          startedAt: batchStartedAt,
        });

        if (savedDirHandle) {
          const itemStartedAt = performance.now();
          setDownloadStates((prev) => ({ ...prev, [item.id]: 'downloading' }));
          setActiveTransfers((prev) => ({
            ...prev,
            [item.id]: { mode: 'download', startedAt: itemStartedAt, progress: null },
          }));
          try {
            await saveTicketToDirectory(savedDirHandle, fmt.ticketId, fmt.filename, (progress) =>
              updateTransferProgress(item.id, 'download', progress)
            );
            setDownloadStates((prev) => ({ ...prev, [item.id]: 'done' }));
            continue;
          } catch {
            // Fall back to browser download if folder write fails
          } finally {
            clearTransfer(item.id);
          }
        }

        if (backgroundDownloadMode || isLikelyIOS()) {
          triggerDirectBrowserDownload(fmt.ticketId, fmt.filename);
          setDownloadStates((prev) => ({ ...prev, [item.id]: 'background' }));
          setBatchDownloadProgress({
            completed: i + 1,
            total: readyItems.length,
            currentItemId: null,
            startedAt: batchStartedAt,
          });
          if (i < readyItems.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, isLikelyIOS() ? 700 : 260));
          }
          continue;
        }

        const itemStartedAt = performance.now();
        setDownloadStates((prev) => ({ ...prev, [item.id]: 'downloading' }));
        setActiveTransfers((prev) => ({
          ...prev,
          [item.id]: { mode: 'download', startedAt: itemStartedAt, progress: null },
        }));

        try {
          await downloadTicketWithProgress(fmt.ticketId, fmt.filename, (progress) =>
            updateTransferProgress(item.id, 'download', progress)
          );
          setDownloadStates((prev) => ({ ...prev, [item.id]: 'done' }));
        } catch {
          triggerDirectBrowserDownload(fmt.ticketId, fmt.filename);
          setDownloadStates((prev) => ({ ...prev, [item.id]: 'background' }));
        } finally {
          clearTransfer(item.id);
        }
      }
    } finally {
      setIsBatchDownloading(false);
      setBatchDownloadProgress(null);
    }
  };

  const handleRemoveItem = (itemId: string) => {
    setQueue((prev) => prev.filter((item) => item.id !== itemId));
    clearTransfer(itemId);
  };

  const handleClearQueue = () => {
    setQueue([]);
    setSelectedFormats({});
    setDownloadStates({});
    setLocationSaveStates({});
    setActiveTransfers({});
    preparedFilesRef.current.clear();
    writePendingResolveUrls([]);
    setActiveFilter('all');
  };

  const resolveMetrics = useMemo(() => {
    if (!isResolving || !resolveProgress) return null;
    const elapsedSec = Math.max(0.1, (nowMs - resolveProgress.startedAt) / 1000);
    if (resolveProgress.done > 0) {
      const percent = Math.min(99, Math.round((resolveProgress.done / resolveProgress.total) * 100));
      const avgPerItem = elapsedSec / resolveProgress.done;
      const etaSec = Math.max(0, avgPerItem * (resolveProgress.total - resolveProgress.done));
      return { percent, elapsedSec, etaSec };
    }
    const firstChunkCap = Math.min(
      85,
      Math.max(20, Math.round((Math.min(3, resolveProgress.total) / resolveProgress.total) * 85))
    );
    const percent = Math.max(
      3,
      Math.min(firstChunkCap, Math.round(firstChunkCap * (1 - Math.exp(-elapsedSec / 2.6))))
    );
    return { percent, elapsedSec, etaSec: null as number | null };
  }, [isResolving, resolveProgress, nowMs]);

  const batchMetrics = useMemo(() => {
    if (!isBatchDownloading || !batchDownloadProgress) return null;
    const elapsedSec = Math.max(0.1, (nowMs - batchDownloadProgress.startedAt) / 1000);
    const currentPercent = batchDownloadProgress.currentItemId
      ? activeTransfers[batchDownloadProgress.currentItemId]?.progress?.percent ?? null
      : null;
    const currentFraction = currentPercent !== null ? currentPercent / 100 : 0;
    const effectiveDone = batchDownloadProgress.completed + currentFraction;
    const percent = Math.min(100, Math.round((effectiveDone / batchDownloadProgress.total) * 100));
    const etaSec =
      effectiveDone >= 0.15
        ? Math.max(0, (elapsedSec / effectiveDone) * (batchDownloadProgress.total - effectiveDone))
        : null;
    return { percent, elapsedSec, etaSec };
  }, [isBatchDownloading, batchDownloadProgress, activeTransfers, nowMs]);

  return (
    <div className="min-h-screen flex flex-col bg-[#F4F6F9] text-slate-900">
      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="sticky top-0 z-30 h-14 bg-white/95 backdrop-blur-md border-b border-slate-200">
        <div className="max-w-6xl mx-auto h-full px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-8">
          <a
            href="#downloader"
            className="font-display text-xl font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
          >
            VeloSave
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <button
              type="button"
              onClick={() => setWorkspaceMode('downloader')}
              className={`hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                workspaceMode === 'downloader' ? 'text-slate-900 font-semibold' : ''
              }`}
            >
              ទាញយកវីដេអូ
            </button>
            <button
              type="button"
              onClick={() => setWorkspaceMode('episodes')}
              className={`hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                workspaceMode === 'episodes' ? 'text-slate-900 font-semibold' : ''
              }`}
            >
              ប្រមូលតំណគ្រប់ភាគ
            </button>
            <a href="#guide" className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">
              របៀបប្រើ
            </a>
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={handlePasteClipboard}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-2 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-slate-900"
            >
              <ClipboardPaste className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>បិទភ្ជាប់តំណ</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1">
        {/* Main Studio Workspace */}
        <section id="downloader" className="py-6 sm:py-9">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8">
            {/* Compact Hero Header + Mode Switcher */}
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div className="max-w-2xl">
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 text-balance leading-snug">
                  ទាញយកវីដេអូ YouTube, Facebook, TikTok &amp; Douyin
                </h1>
                <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
                  ប្រមូលតំណគ្រប់ភាគដោយស្វ័យប្រវត្តិ ទាញយកបន្តក្នុង Background និងរក្សាទុកចូលឧបករណ៍ផ្ទាល់។
                </p>
              </div>

              <div
                role="tablist"
                aria-label="ជម្រើសមុខងារ"
                className="inline-flex p-1 bg-white border border-slate-200 rounded-2xl gap-1 self-start md:self-auto shrink-0"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceMode === 'downloader'}
                  onClick={() => setWorkspaceMode('downloader')}
                  className={`min-h-[42px] px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-xl inline-flex items-center gap-2 transition-colors whitespace-nowrap cursor-pointer ${
                    workspaceMode === 'downloader'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                  }`}
                >
                  <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>ទាញយកវីដេអូ</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceMode === 'episodes'}
                  onClick={() => setWorkspaceMode('episodes')}
                  className={`min-h-[42px] px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-xl inline-flex items-center gap-2 transition-colors whitespace-nowrap cursor-pointer ${
                    workspaceMode === 'episodes'
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                  }`}
                >
                  <ListOrdered className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>ប្រមូលតំណគ្រប់ភាគ</span>
                </button>
              </div>
            </div>

            {workspaceMode === 'episodes' ? (
              <div className="mt-6">
                <EpisodeCollector onSendLinksToDownloader={handleReceiveSeriesLinks} />
              </div>
            ) : (
              <>
                {/* Top Studio Control Row */}
                <div className="mt-6 grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
              {/* Left: Batch Link Input Card */}
              <div className="lg:col-span-8 bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                    <label htmlFor="batch-urls" className="text-sm font-semibold text-slate-900">
                      តំណភ្ជាប់វីដេអូ ឬតំណ Profile (ទាញយកម្តងមួយ Profile · Unlimited)
                    </label>
                    <div className="flex items-center gap-2 text-xs text-slate-500 font-mono tabular-nums">
                      <span>{detectedUrls.length} តំណ</span>
                      {detectedUrls.length > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            {(['youtube', 'facebook', 'tiktok', 'douyin'] as Platform[])
                              .filter((p) => detectedPlatformSummary[p] > 0)
                              .map((p) => `${getPlatformDisplayName(p)} (${detectedPlatformSummary[p]})`)
                              .join(' · ') || 'កំពុងត្រួតពិនិត្យ'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <textarea
                    id="batch-urls"
                    ref={textareaRef}
                    rows={4}
                    value={rawInput}
                    onChange={(e) => {
                      setRawInput(e.target.value);
                      if (bannerNotice) setBannerNotice(null);
                    }}
                    placeholder={`បិទភ្ជាប់តំណ Profile (Douyin / TikTok / YouTube) ដើម្បីទាញយក Unlimited ឬតំណវីដេអូ៖\nhttps://m.douyin.com/share/user/...\nhttps://www.tiktok.com/@username\nhttps://www.youtube.com/watch?v=...`}
                    className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600 transition-colors resize-y leading-relaxed"
                  />

                  {bannerNotice && (
                    <div
                      role="status"
                      className={`mt-3 px-3.5 py-2.5 rounded-xl text-xs sm:text-sm border ${
                        bannerNotice.type === 'error'
                          ? 'bg-red-50 border-red-200 text-red-700'
                          : 'bg-blue-50 border-blue-200 text-blue-800'
                      }`}
                    >
                      {bannerNotice.text}
                    </div>
                  )}
                </div>

                <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handlePasteClipboard}
                        className="min-h-[44px] px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                      >
                        <ClipboardPaste className="w-4 h-4 shrink-0" aria-hidden="true" />
                        <span>បិទភ្ជាប់</span>
                      </button>

                      {rawInput.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setRawInput('');
                            setBannerNotice(null);
                          }}
                          className="min-h-[44px] px-3.5 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-xl inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                        >
                          <Eraser className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span>សម្អាត</span>
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={handleResolveBatch}
                      disabled={isResolving || isExpandingProfile}
                      className="min-h-[44px] px-6 py-2.5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-blue-500 rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-blue-600"
                    >
                      {isExpandingProfile ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                          <span>កំពុងប្រមូល Profile...</span>
                        </>
                      ) : isResolving && resolveMetrics ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                          <span className="font-mono tabular-nums">
                            {resolveMetrics.percent}% · {formatSecLabel(resolveMetrics.elapsedSec)}
                          </span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span>វិភាគ និងរៀបចំទាញយក</span>
                        </>
                      )}
                    </button>
                  </div>

                  {isResolving && resolveProgress && resolveMetrics && (
                    <div role="status" aria-live="polite" className="pt-1 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-700">
                          កំពុងរៀបចំវីដេអូ ({resolveProgress.done}/{resolveProgress.total})
                        </span>
                        <span className="font-mono tabular-nums text-slate-600">
                          <span className="font-semibold text-blue-700">{resolveMetrics.percent}%</span>
                          {' · '}
                          {formatSecLabel(resolveMetrics.elapsedSec)}
                          {resolveMetrics.etaSec !== null && resolveMetrics.etaSec > 0.2
                            ? ` · នៅសល់ ~${formatSecLabel(resolveMetrics.etaSec)}`
                            : ''}
                        </span>
                      </div>
                      <progress
                        className="velosave-progress h-2"
                        value={resolveMetrics.percent}
                        max={100}
                        aria-label="ភាគរយវិភាគតំណភ្ជាប់"
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* Right: Compact Preferences Card */}
              <aside className="lg:col-span-4 bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4">
                {/* Quality Preference */}
                <div>
                  <h3 className="text-xs font-semibold text-slate-500">
                    គុណភាពលំនាំដើម
                  </h3>
                  <div className="mt-2 grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl">
                    {(
                      [
                        { id: 'hd', label: 'HD ខ្ពស់' },
                        { id: 'sd', label: 'SD លឿន' },
                        { id: 'audio', label: 'សំឡេង' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handlePreferenceChange(opt.id)}
                        className={`min-h-[38px] px-2 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                          qualityPref === opt.id
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Background Download Continuity Toggle */}
                <div className="border-t border-slate-100 pt-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-slate-900">
                        ទាញយកក្នុង Background
                      </h3>
                      <p className="text-xs text-slate-500 mt-0.5 leading-snug">
                        {backgroundDownloadMode
                          ? 'បន្តទាញយកទោះចេញពីវេបសាយ'
                          : 'បង្ហាញ % និងរបារក្នុងទំព័រនេះ'}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={backgroundDownloadMode}
                      aria-label="ទាញយកបន្តទោះចេញពីវេបសាយ"
                      onClick={() => setBackgroundDownloadMode((prev) => !prev)}
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-blue-600 ${
                        backgroundDownloadMode ? 'bg-blue-600' : 'bg-slate-300'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                          backgroundDownloadMode ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* Save Destination */}
                <div className="border-t border-slate-100 pt-3.5">
                  <h3 className="text-xs font-semibold text-slate-500">
                    ទីតាំងរក្សាទុក
                  </h3>
                  {canPickFolder ? (
                    <div className="mt-2">
                      {savedDirHandle ? (
                        <div className="flex items-center justify-between gap-2 px-3 py-2 bg-emerald-50 border border-emerald-200 rounded-xl">
                          <div className="flex items-center gap-2 min-w-0">
                            <FolderCheck className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                            <span className="text-xs font-mono font-medium text-emerald-900 truncate">
                              {savedDirHandle.name}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleChooseFolder()}
                              className="px-2 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100 rounded cursor-pointer"
                            >
                              ប្តូរ
                            </button>
                            <button
                              type="button"
                              onClick={() => setSavedDirHandle(null)}
                              aria-label="ត្រឡប់ទៅប្រើ Downloads លំនាំដើម"
                              className="p-1 text-emerald-700 hover:bg-emerald-100 rounded cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleChooseFolder()}
                          className="w-full min-h-[42px] px-3.5 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-xl inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                        >
                          <FolderOpen className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span>រើស Folder រក្សាទុក</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                      ចុច <span className="font-semibold text-slate-800">Photos / Files</span> លើកាតវីដេអូ ដើម្បីរើសកន្លែងរក្សាទុកតាមចិត្ត។
                    </p>
                  )}
                </div>
              </aside>
            </div>

            {/* Full-Width Video Queue Section */}
            <div className="mt-8 space-y-4">
              {/* Queue Toolbar */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <h2 className="text-lg font-bold text-slate-900">
                    បញ្ជីវីដេអូ
                  </h2>
                  <span className="text-xs text-slate-500 font-mono tabular-nums">
                    {queue.length === 0
                      ? 'មិនទាន់មានវីដេអូ'
                      : savedDirHandle
                      ? `${readyItems.length}/${queue.length} · Folder «${savedDirHandle.name}»`
                      : `${readyItems.length}/${queue.length} រួចរាល់`}
                  </span>
                </div>

                {queue.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {/* Filter Tabs */}
                    <div className="flex items-center gap-1 p-1 bg-white border border-slate-200 rounded-xl overflow-x-auto">
                      {(
                        [
                          { id: 'all', label: 'ទាំងអស់' },
                          { id: 'youtube', label: 'YouTube' },
                          { id: 'facebook', label: 'Facebook' },
                          { id: 'tiktok', label: 'TikTok' },
                          { id: 'douyin', label: 'Douyin' },
                        ] as const
                      ).map((tab) => {
                        const count =
                          tab.id === 'all'
                            ? queue.length
                            : queue.filter((i) => i.platform === tab.id).length;
                        if (tab.id !== 'all' && count === 0) return null;
                        const active = activeFilter === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => setActiveFilter(tab.id)}
                            className={`px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              active
                                ? 'bg-slate-900 text-white'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {tab.label} <span className="font-mono tabular-nums opacity-75">({count})</span>
                          </button>
                        );
                      })}
                    </div>

                    {readyItems.length > 0 && (
                      <button
                        type="button"
                        onClick={handleDownloadAll}
                        disabled={isBatchDownloading}
                        className="min-h-[42px] px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-700 rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-slate-900"
                      >
                        {isBatchDownloading && batchMetrics ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                            <span className="font-mono tabular-nums">
                              {batchMetrics.percent}% · {formatSecLabel(batchMetrics.elapsedSec)}
                            </span>
                          </>
                        ) : (
                          <>
                            <FolderDown className="w-4 h-4 shrink-0" aria-hidden="true" />
                            <span>
                              {savedDirHandle
                                ? `ទុកទាំងអស់ (${readyItems.length})`
                                : `ទាញយកទាំងអស់ (${readyItems.length})`}
                            </span>
                          </>
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={handleClearQueue}
                      className="min-h-[42px] px-3 py-2 text-xs font-medium text-slate-600 hover:text-red-600 hover:bg-white border border-transparent hover:border-slate-200 rounded-xl inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                    >
                      <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>សម្អាត</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Batch Progress Banner */}
              {isBatchDownloading && batchDownloadProgress && batchMetrics && (
                <div
                  role="status"
                  aria-live="polite"
                  className="bg-white border border-blue-200 rounded-2xl px-4 sm:px-5 py-3.5 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-800">
                      កំពុងទាញយកវីដេអូទាំងអស់ ({batchDownloadProgress.completed}/{batchDownloadProgress.total})
                    </span>
                    <span className="font-mono tabular-nums text-slate-700">
                      <span className="font-semibold text-blue-700">{batchMetrics.percent}%</span>
                      {' · '}
                      {formatSecLabel(batchMetrics.elapsedSec)}
                      {batchMetrics.etaSec !== null && batchMetrics.etaSec > 0.2
                        ? ` · នៅសល់ ~${formatSecLabel(batchMetrics.etaSec)}`
                        : ''}
                    </span>
                  </div>
                  <progress
                    className="velosave-progress h-2"
                    value={batchMetrics.percent}
                    max={100}
                    aria-label="ភាគរយទាញយកទាំងអស់"
                  />
                </div>
              )}

              {/* Loading Skeleton Cards */}
              {isResolving && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {Array.from({
                    length: Math.min(
                      Math.max(1, (resolveProgress?.total ?? detectedUrls.length) - (resolveProgress?.done ?? 0)),
                      2
                    ),
                  }).map((_, idx) => (
                    <div
                      key={idx}
                      className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex items-start gap-3.5 animate-pulse"
                    >
                      <div className="w-24 sm:w-28 h-16 rounded-xl bg-slate-200 shrink-0" />
                      <div className="flex-1 space-y-2.5">
                        <div className="h-3 w-28 bg-slate-200 rounded" />
                        <div className="h-4 w-4/5 bg-slate-200 rounded" />
                        <div className="h-3 w-1/2 bg-slate-100 rounded" />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Populated Video Cards Grid */}
              {filteredQueue.length > 0 && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {filteredQueue.map((item) => (
                    <QueueItemRow
                      key={item.id}
                      item={item}
                      selectedTicketId={selectedFormats[item.id] || item.formats[0]?.ticketId || ''}
                      downloadState={downloadStates[item.id] || 'idle'}
                      locationSaveState={locationSaveStates[item.id] || 'idle'}
                      activeTransfer={activeTransfers[item.id]}
                      nowMs={nowMs}
                      hasCustomFolder={Boolean(savedDirHandle)}
                      locationActionMode={locationActionMode}
                      onSelectFormat={(itemId, ticketId) =>
                        setSelectedFormats((prev) => ({ ...prev, [itemId]: ticketId }))
                      }
                      onDownloadSingle={handleDownloadSingle}
                      onSaveToChosenLocation={handleSaveToChosenLocation}
                      onRemove={handleRemoveItem}
                    />
                  ))}
                </div>
              )}

              {/* Compact Empty State */}
              {!isResolving && queue.length === 0 && (
                <div className="bg-white border border-slate-200 rounded-2xl py-8 px-6 text-center">
                  <div className="w-11 h-11 rounded-xl bg-slate-100 flex items-center justify-center mx-auto text-slate-500">
                    <Download className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <h3 className="mt-3 text-sm font-semibold text-slate-900">
                    មិនទាន់មានវីដេអូក្នុងបញ្ជីនៅឡើយទេ
                  </h3>
                  <p className="mt-1 text-xs sm:text-sm text-slate-500 max-w-md mx-auto leading-relaxed">
                    បិទភ្ជាប់តំណភ្ជាប់នៅប្រអប់ខាងលើ រួចចុច «វិភាគ និងរៀបចំទាញយក»។
                  </p>
                </div>
              )}
            </div>
              </>
            )}
          </div>
        </section>

        {/* Clean Guide Section */}
        <section id="guide" className="py-10 border-t border-slate-200 bg-white">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8">
            <h2 className="font-display text-lg sm:text-xl font-bold text-slate-900">
              របៀបប្រើប្រាស់ងាយៗ
            </h2>
            <div className="mt-5 grid grid-cols-1 md:grid-cols-3 gap-6">
              {[
                {
                  step: '01. ប្រមូលតំណគ្រប់ភាគ ឬបិទភ្ជាប់តំណ',
                  text: 'ប្រើមុខងារ «ប្រមូលតំណគ្រប់ភាគ» ដើម្បីទាញ និងតម្រៀបលេខភាគស្វ័យប្រវត្តិ (០១, ០២, ០៣...) រួចចុច Copy ឬដាក់ចូលប្រអប់ទាញយកភ្លាម។',
                },
                {
                  step: '02. ទាញយក ឬរើសទីតាំង',
                  text: 'ចុច «ទាញយក» ដើម្បីទាញចូលឧបករណ៍ (បន្តទាញយកទោះចេញពីវេបសាយ) ឬចុច «Photos / Files» ដើម្បីរើសទីតាំងទុក។',
                },
                {
                  step: '03. ទាញយកទាំងអស់ព្រមគ្នា',
                  text: 'ចុច «ទាញយកទាំងអស់» ដើម្បីទាញយកគ្រប់វីដេអូក្នុងបញ្ជីក្នុងពេលតែមួយ។',
                },
              ].map((item) => (
                <div key={item.step} className="border-t border-slate-200 pt-3.5">
                  <h3 className="text-sm font-semibold text-slate-900">{item.step}</h3>
                  <p className="mt-1 text-xs sm:text-sm text-slate-600 leading-relaxed">{item.text}</p>
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-slate-200 bg-[#F4F6F9] py-5">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <span>© 2026 VeloSave · គ្មានការរក្សាទុកឯកសារលើម៉ាស៊ីនមេ</span>
          <span>ទាញយក និងរក្សាទុកចូលឧបករណ៍ផ្ទាល់</span>
        </div>
      </footer>
    </div>
  );
}
