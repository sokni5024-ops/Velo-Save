import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  Check,
  CheckSquare,
  ClipboardPaste,
  Copy,
  Download,
  Eraser,
  Filter,
  ListOrdered,
  Loader2,
  Search,
  Square,
  X,
} from 'lucide-react';
import type { EpisodeLinkItem, ExtractEpisodesResponse, ResolvedVideo } from '../types.ts';
import { parseApiResponse } from '../lib/http.ts';
import { getPlatformDisplayName, PlatformIcon } from './PlatformIcon.tsx';

const EPISODES_STORAGE_KEY = 'velosave_episodes_v1';

interface SavedEpisodesState {
  inputUrl: string;
  result: ExtractEpisodesResponse | null;
}

function loadSavedEpisodes(): SavedEpisodesState {
  const fallback: SavedEpisodesState = { inputUrl: '', result: null };
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(EPISODES_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SavedEpisodesState>;
    return {
      inputUrl: typeof parsed.inputUrl === 'string' ? parsed.inputUrl : '',
      result:
        parsed.result && Array.isArray(parsed.result.episodes) ? parsed.result : null,
    };
  } catch {
    return fallback;
  }
}

function formatDuration(sec?: number): string | null {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return null;
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function formatElapsedSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0.0s';
  return `${sec.toFixed(1)}s`;
}

async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.className = 'fixed -left-[9999px] top-0 opacity-0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

interface EpisodeCollectorProps {
  onSendLinksToDownloader: (
    urls: string[],
    options?: {
      autoResolve?: boolean;
      seriesTitle?: string;
      resolvedVideos?: ResolvedVideo[];
    }
  ) => void;
}

export function EpisodeCollector({ onSendLinksToDownloader }: EpisodeCollectorProps) {
  const initialState = useMemo(() => loadSavedEpisodes(), []);
  const [seriesUrl, setSeriesUrl] = useState(initialState.inputUrl);
  const [result, setResult] = useState<ExtractEpisodesResponse | null>(initialState.result);
  const [filterQuery, setFilterQuery] = useState(
    initialState.result?.detectedSeriesKeyword || ''
  );
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>(() => {
    const map: Record<string, boolean> = {};
    if (initialState.result?.episodes) {
      for (const ep of initialState.result.episodes) {
        map[ep.id] = true;
      }
    }
    return map;
  });
  const [sortAsc, setSortAsc] = useState(true);
  const [isExtracting, setIsExtracting] = useState(false);
  const [extractStartedAt, setExtractStartedAt] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => performance.now());
  const [notice, setNotice] = useState<{ type: 'error' | 'info'; text: string } | null>(null);
  const [copiedMode, setCopiedMode] = useState<'urls' | 'numbered' | null>(null);
  const [copiedSingleId, setCopiedSingleId] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      const payload: SavedEpisodesState = {
        inputUrl: seriesUrl,
        result,
      };
      window.localStorage.setItem(EPISODES_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors
    }
  }, [seriesUrl, result]);

  useEffect(() => {
    if (!isExtracting) return;
    setNowMs(performance.now());
    const timer = window.setInterval(() => {
      setNowMs(performance.now());
    }, 150);
    return () => window.clearInterval(timer);
  }, [isExtracting]);

  const loadingMetrics = useMemo(() => {
    if (!isExtracting || extractStartedAt === null) return null;
    const elapsedSec = Math.max(0.1, (nowMs - extractStartedAt) / 1000);
    const percent = Math.max(5, Math.min(92, Math.round(92 * (1 - Math.exp(-elapsedSec / 3.2)))));
    return { percent, elapsedSec };
  }, [isExtracting, extractStartedAt, nowMs]);

  const filteredEpisodes = useMemo<EpisodeLinkItem[]>(() => {
    if (!result?.episodes) return [];
    const q = filterQuery.trim().toLowerCase();
    const base = q
      ? result.episodes.filter(
          (ep) =>
            ep.title.toLowerCase().includes(q) ||
            ep.formattedNumber.includes(q) ||
            ep.url.toLowerCase().includes(q)
        )
      : result.episodes;
    return sortAsc ? base : [...base].reverse();
  }, [result, filterQuery, sortAsc]);

  const selectedEpisodes = useMemo(
    () => filteredEpisodes.filter((ep) => selectedIds[ep.id] !== false),
    [filteredEpisodes, selectedIds]
  );

  const allSelected =
    filteredEpisodes.length > 0 && selectedEpisodes.length === filteredEpisodes.length;

  const extractEpisodes = async (targetUrl: string) => {
    const trimmed = targetUrl.trim();
    setNotice(null);
    setCopiedMode(null);

    if (!trimmed) {
      setNotice({
        type: 'error',
        text: 'សូមបិទភ្ជាប់តំណ Profile, Playlist ឬតំណភាគទី ១ ជាមុនសិន។',
      });
      inputRef.current?.focus();
      return;
    }

    const startedAt = performance.now();
    setExtractStartedAt(startedAt);
    setNowMs(startedAt);
    setIsExtracting(true);

    try {
      const response = await fetch('/api/episodes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });

      const parsed = await parseApiResponse<ExtractEpisodesResponse>(
        response,
        'មិនអាចទាញយកបញ្ជីភាគពីតំណភ្ជាប់នេះបានទេ។'
      );
      if (!parsed.ok || !parsed.data || !Array.isArray(parsed.data.episodes)) {
        setNotice({
          type: 'error',
          text: parsed.errorMessage || 'មិនអាចទាញយកបញ្ជីភាគពីតំណភ្ជាប់នេះបានទេ។',
        });
        return;
      }
      const data = parsed.data;

      setResult(data);
      setFilterQuery(data.detectedSeriesKeyword || '');
      const nextSelected: Record<string, boolean> = {};
      for (const ep of data.episodes) {
        nextSelected[ep.id] = true;
      }
      setSelectedIds(nextSelected);
      setSortAsc(true);
    } catch {
      setNotice({
        type: 'error',
        text: 'ការភ្ជាប់ទៅម៉ាស៊ីនមេមានបញ្ហា សូមពិនិត្យអ៊ីនធឺណិតរបស់អ្នក។',
      });
    } finally {
      setIsExtracting(false);
      setExtractStartedAt(null);
    }
  };

  const handleClearEpisodes = () => {
    setSeriesUrl('');
    setResult(null);
    setFilterQuery('');
    setSelectedIds({});
    setNotice(null);
    setCopiedMode(null);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(EPISODES_STORAGE_KEY);
      } catch {}
    }
  };

  const handlePaste = async () => {
    setNotice(null);
    try {
      if (!navigator.clipboard?.readText) {
        inputRef.current?.focus();
        setNotice({
          type: 'info',
          text: 'សូមចុចឱ្យជាប់ក្នុងប្រអប់ខាងលើ ដើម្បីបិទភ្ជាប់ (Paste) តំណភ្ជាប់។',
        });
        return;
      }
      const clipText = (await navigator.clipboard.readText()).trim();
      if (!clipText) {
        inputRef.current?.focus();
        setNotice({
          type: 'info',
          text: 'Clipboard ទទេ — សូមចម្លងតំណ Profile, Playlist ឬភាគទី ១ ជាមុនសិន។',
        });
        return;
      }
      const firstLineUrl = clipText.match(/https?:\/\/[^\s,]+/i)?.[0] || clipText;
      setSeriesUrl(firstLineUrl);
      void extractEpisodes(firstLineUrl);
    } catch {
      inputRef.current?.focus();
      setNotice({
        type: 'info',
        text: 'កម្មវិធីរុករកមិនអនុញ្ញាតឱ្យអាន Clipboard ស្វ័យប្រវត្តិទេ — សូម Paste ដោយផ្ទាល់។',
      });
    }
  };

  const handleCopyAll = async (mode: 'urls' | 'numbered') => {
    if (selectedEpisodes.length === 0) {
      setNotice({
        type: 'error',
        text: 'សូមជ្រើសរើសភាគយ៉ាងតិច ១ ដើម្បីចម្លង។',
      });
      return;
    }

    const text =
      mode === 'urls'
        ? selectedEpisodes.map((ep) => ep.url).join('\n')
        : selectedEpisodes
            .map((ep) => `ភាគ ${ep.formattedNumber} | ${ep.title}\n${ep.url}`)
            .join('\n\n');

    const ok = await copyTextSafely(text);
    if (ok) {
      setCopiedMode(mode);
      window.setTimeout(() => {
        setCopiedMode((prev) => (prev === mode ? null : prev));
      }, 3000);
    } else {
      setNotice({
        type: 'error',
        text: 'មិនអាចចម្លងស្វ័យប្រវត្តិបានទេ — សូមប្រើប៊ូតុង «បញ្ជូនទៅទាញយក» ផ្ទាល់។',
      });
    }
  };

  const handleCopySingle = async (ep: EpisodeLinkItem) => {
    const ok = await copyTextSafely(ep.url);
    if (ok) {
      setCopiedSingleId(ep.id);
      window.setTimeout(() => {
        setCopiedSingleId((prev) => (prev === ep.id ? null : prev));
      }, 2000);
    }
  };

  const handleToggleAll = () => {
    const nextValue = !allSelected;
    setSelectedIds((prev) => {
      const nextMap = { ...prev };
      for (const ep of filteredEpisodes) {
        nextMap[ep.id] = nextValue;
      }
      return nextMap;
    });
  };

  const handleToggleOne = (id: string) => {
    setSelectedIds((prev) => ({
      ...prev,
      [id]: prev[id] === false,
    }));
  };

  return (
    <div className="space-y-6">
      {/* Step 1: Paste Profile, Playlist, or Part 1 URL */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <label htmlFor="series-url-input" className="text-sm sm:text-base font-bold text-slate-900">
              ទាញយកម្តងមួយ Profile (Unlimited) ឬប្រមូលតំណគ្រប់ភាគ
            </label>
            <p className="text-xs text-slate-500 mt-0.5">
              បិទភ្ជាប់តំណ Profile អ្នកបង្ហោះ · តំណ Playlist/Collection · ឬតំណភាគទី ១ (Douyin, TikTok, YouTube, Facebook)
            </p>
          </div>
          <span className="text-xs text-slate-500 font-mono tabular-nums">
            ប្រមូលទាំងអស់ Unlimited · តម្រៀប 01 → ចប់
          </span>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void extractEpisodes(seriesUrl);
          }}
          className="flex flex-col sm:flex-row gap-2.5"
        >
          <div className="relative flex-1 min-w-0">
            <input
              id="series-url-input"
              ref={inputRef}
              type="url"
              value={seriesUrl}
              onChange={(e) => {
                setSeriesUrl(e.target.value);
                if (notice) setNotice(null);
              }}
              placeholder="បិទភ្ជាប់តំណ Profile ឬតំណភាគទី ១ (douyin.com/user/... , v.douyin.com/... , tiktok.com/@... , youtube.com/...)"
              className="w-full min-h-[46px] rounded-xl border border-slate-200 bg-slate-50/70 pl-3.5 pr-10 py-2.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600 transition-colors"
            />
            {seriesUrl.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSeriesUrl('');
                  setNotice(null);
                }}
                aria-label="សម្អាតតំណ"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[34px] min-w-[34px] inline-flex items-center justify-center text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <Eraser className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handlePaste()}
              disabled={isExtracting}
              className="min-h-[46px] px-4 py-2.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <ClipboardPaste className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>បិទភ្ជាប់</span>
            </button>

            <button
              type="submit"
              disabled={isExtracting}
              className="min-h-[46px] px-5 py-2.5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-blue-500 rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-blue-600 flex-1 sm:flex-initial"
            >
              {isExtracting && loadingMetrics ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span className="font-mono tabular-nums">
                    {loadingMetrics.percent}% · {formatElapsedSec(loadingMetrics.elapsedSec)}
                  </span>
                </>
              ) : (
                <>
                  <Search className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>រកតំណគ្រប់ភាគ</span>
                </>
              )}
            </button>

            {result && (
              <button
                type="button"
                onClick={handleClearEpisodes}
                title="សម្អាតលទ្ធផល"
                className="min-h-[46px] px-3.5 py-2.5 text-xs font-medium text-slate-600 hover:text-red-600 hover:bg-red-50 border border-slate-200 rounded-xl inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Eraser className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">សម្អាត</span>
              </button>
            )}
          </div>
        </form>

        {isExtracting && loadingMetrics && (
          <div role="status" aria-live="polite" className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-700">
                កំពុងប្រមូល និងតម្រៀបលេខភាគដោយស្វ័យប្រវត្តិ...
              </span>
              <span className="font-mono tabular-nums text-slate-600">
                <span className="font-semibold text-blue-700">{loadingMetrics.percent}%</span>
                {' · '}
                {formatElapsedSec(loadingMetrics.elapsedSec)}
              </span>
            </div>
            <progress
              className="velosave-progress h-2"
              value={loadingMetrics.percent}
              max={100}
              aria-label="ភាគរយប្រមូលតំណគ្រប់ភាគ"
            />
          </div>
        )}

        {notice && (
          <div
            role="status"
            className={`px-3.5 py-2.5 rounded-xl text-xs sm:text-sm border ${
              notice.type === 'error'
                ? 'bg-red-50 border-red-200 text-red-700'
                : 'bg-blue-50 border-blue-200 text-blue-800'
            }`}
          >
            {notice.text}
          </div>
        )}
      </div>

      {/* Step 2: Sorted & Numbered Episodes Output */}
      {result && result.episodes.length > 0 ? (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
          {/* Header & Primary Copy Actions */}
          <div className="p-4 sm:p-5 border-b border-slate-200 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                    <PlatformIcon platform={result.platform} className="w-3.5 h-3.5 shrink-0" />
                    {getPlatformDisplayName(result.platform)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums font-medium text-slate-700">
                    {filterQuery.trim()
                      ? `កំពុងបង្ហាញ ${filteredEpisodes.length}/${result.totalCount} វីដេអូ`
                      : `រកឃើញ ${result.totalCount} វីដេអូ${result.sourceKind === 'profile' ? ' (Profile Unlimited)' : ''}`}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    បានជ្រើស {selectedEpisodes.length}/{filteredEpisodes.length}
                  </span>
                </div>
                <h2 className="mt-1 text-base sm:text-lg font-bold text-slate-900 line-clamp-2 leading-snug">
                  {result.seriesTitle}
                </h2>
              </div>

              {/* Primary Action Buttons */}
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    if (selectedEpisodes.length === 0) return;
                    const resolvedVideos = selectedEpisodes
                      .map((ep) => ep.resolvedVideo)
                      .filter((v): v is ResolvedVideo => Boolean(v && v.status === 'ready'));
                    onSendLinksToDownloader(
                      selectedEpisodes.map((ep) => ep.url),
                      {
                        autoResolve: true,
                        seriesTitle: result.seriesTitle,
                        resolvedVideos,
                      }
                    );
                  }}
                  disabled={selectedEpisodes.length === 0}
                  className="min-h-[44px] px-5 py-2 text-xs sm:text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-blue-600"
                >
                  <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>ទាញយកទាំងអស់ ({selectedEpisodes.length})</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleCopyAll('urls')}
                  className={`min-h-[44px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-slate-900 ${
                    copiedMode === 'urls'
                      ? 'bg-emerald-600 text-white'
                      : 'bg-slate-100 hover:bg-slate-200 text-slate-800'
                  }`}
                >
                  {copiedMode === 'urls' ? (
                    <>
                      <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>បានចម្លង {selectedEpisodes.length} តំណ!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>Copy តំណ ({selectedEpisodes.length})</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Filter by Series Name (super helpful on creator profiles with multiple dramas!) */}
            {result.totalCount > 2 && (
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-2 border-t border-slate-100">
                <div className="relative flex-1 min-w-0">
                  <Filter
                    className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={filterQuery}
                    onChange={(e) => setFilterQuery(e.target.value)}
                    placeholder="ច្រោះតាមឈ្មោះរឿង ឬលេខភាគ (ឧ. Obsessive, Season 2, EP...)"
                    aria-label="ច្រោះតាមឈ្មោះរឿង ឬលេខភាគ"
                    className="w-full min-h-[38px] rounded-xl border border-slate-200 bg-slate-50/70 pl-8 pr-8 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  />
                  {filterQuery.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setFilterQuery('')}
                      aria-label="បង្ហាញគ្រប់វីដេអូទាំងអស់"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {filterQuery.trim() && (
                  <button
                    type="button"
                    onClick={() => setFilterQuery('')}
                    className="min-h-[38px] px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-xl whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    បង្ហាញទាំងអស់ ({result.totalCount})
                  </button>
                )}
              </div>
            )}

            {/* Secondary Controls: Select All, Sort Order, Copy With Numbering */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleToggleAll}
                  className="min-h-[38px] px-3 py-1.5 font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {allSelected ? (
                    <CheckSquare className="w-4 h-4 text-blue-600 shrink-0" aria-hidden="true" />
                  ) : (
                    <Square className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                  )}
                  <span>{allSelected ? 'ដកការជ្រើសទាំងអស់' : 'ជ្រើសគ្រប់ភាគ'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setSortAsc((prev) => !prev)}
                  className="min-h-[38px] px-3 py-1.5 font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <ArrowDownUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{sortAsc ? 'លំដាប់: ភាគ ០១ → ចប់' : 'លំដាប់: ចុង → ភាគ ០១'}</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => void handleCopyAll('numbered')}
                className={`min-h-[38px] px-3 py-1.5 font-medium rounded-lg inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  copiedMode === 'numbered'
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                {copiedMode === 'numbered' ? (
                  <>
                    <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>បានចម្លងបញ្ជីលេខភាគ!</span>
                  </>
                ) : (
                  <>
                    <ListOrdered className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>Copy ភ្ជាប់លេខភាគ &amp; ចំណងជើង</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Sequential Episode Rows */}
          {filteredEpisodes.length > 0 ? (
            <div className="divide-y divide-slate-100 max-h-[540px] overflow-y-auto">
              {filteredEpisodes.map((ep, idx) => {
                const isChecked = selectedIds[ep.id] !== false;
                const durationLabel = formatDuration(ep.durationSec);
                const isCopied = copiedSingleId === ep.id;

                const prevEp = idx > 0 ? filteredEpisodes[idx - 1] : null;
                const showSeasonHeader = !prevEp || prevEp.seasonNumber !== ep.seasonNumber;

                return (
                  <div key={ep.id} className="flex flex-col">
                    {showSeasonHeader && (
                      <div className="px-4 sm:px-5 py-2.5 bg-slate-100 text-xs font-bold text-slate-800 uppercase tracking-wider border-y border-slate-200 flex items-center justify-between">
                        <span>{ep.seasonTitle}</span>
                        <span className="font-mono tabular-nums text-slate-500 font-normal">
                          {filteredEpisodes.filter((e) => e.seasonNumber === ep.seasonNumber).length} ភាគ
                        </span>
                      </div>
                    )}
                    <div
                      className={`px-4 sm:px-5 py-3 flex items-center gap-3 transition-colors ${
                        isChecked ? 'bg-white hover:bg-slate-50/70' : 'bg-slate-50/60 opacity-60'
                      }`}
                    >
                    <button
                      type="button"
                      onClick={() => handleToggleOne(ep.id)}
                      aria-label={isChecked ? `ដកភាគ ${ep.formattedNumber}` : `ជ្រើសភាគ ${ep.formattedNumber}`}
                      className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 shrink-0 cursor-pointer"
                    >
                      {isChecked ? (
                        <CheckSquare className="w-4 h-4 text-blue-600" aria-hidden="true" />
                      ) : (
                        <Square className="w-4 h-4 text-slate-400" aria-hidden="true" />
                      )}
                    </button>

                    {/* Standardized Episode Number */}
                    <div className="w-16 sm:w-20 shrink-0 font-mono tabular-nums text-xs sm:text-sm font-bold text-blue-700 bg-blue-50/80 border border-blue-200/80 rounded-lg px-2 py-1.5 text-center">
                      ភាគ {ep.formattedNumber}
                    </div>

                    {/* Episode Title + Canonical URL */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="text-xs sm:text-sm font-semibold text-slate-900 truncate">
                          {ep.title}
                        </p>
                        {durationLabel && (
                          <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                            {durationLabel}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] sm:text-xs font-mono text-slate-500 truncate mt-0.5">
                        {ep.url}
                      </p>
                    </div>

                    {/* Single Copy Button */}
                    <button
                      type="button"
                      onClick={() => void handleCopySingle(ep)}
                      aria-label={`Copy តំណភាគ ${ep.formattedNumber}`}
                      className={`min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 transition-colors shrink-0 cursor-pointer ${
                        isCopied
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 border border-slate-200'
                      }`}
                    >
                      {isCopied ? (
                        <>
                          <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span>រួច</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span className="hidden sm:inline">Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          ) : (
            <div className="py-8 px-6 text-center text-xs sm:text-sm text-slate-500">
              មិនមានភាគដែលត្រូវនឹងពាក្យស្វែងរក «{filterQuery}» ទេ។{' '}
              <button
                type="button"
                onClick={() => setFilterQuery('')}
                className="text-blue-600 font-semibold hover:underline cursor-pointer"
              >
                បង្ហាញទាំងអស់
              </button>
            </div>
          )}
        </div>
      ) : (
        !isExtracting && (
          <div className="bg-white border border-slate-200 rounded-2xl py-8 px-6 text-center">
            <div className="w-11 h-11 rounded-xl bg-slate-100 flex items-center justify-center mx-auto text-slate-500">
              <ListOrdered className="w-5 h-5" aria-hidden="true" />
            </div>
            <h3 className="mt-3 text-sm font-semibold text-slate-900">
              បិទភ្ជាប់តំណ Profile, Playlist ឬតំណភាគទី ១ ក៏ទាញបានគ្រប់ភាគដែរ
            </h3>
            <p className="mt-1 text-xs sm:text-sm text-slate-500 max-w-lg mx-auto leading-relaxed">
              ប្រព័ន្ធនឹងទាញយកបញ្ជីវីដេអូទាំងអស់ បង់លេខ និងតម្រៀបតាមភាគ ០១, ០២, ០៣... ដោយស្វ័យប្រវត្តិ រួចចុច Copy ដាក់ទាញយកភ្លាម។
            </p>
          </div>
        )
      )}
    </div>
  );
}
