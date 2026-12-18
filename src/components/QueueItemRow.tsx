import { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileVideo,
  Film,
  FolderOpen,
  Loader2,
  Share2,
  Trash2,
} from 'lucide-react';
import type { TransferProgress } from '../lib/deviceSave.ts';
import type { ResolvedVideo } from '../types.ts';
import { getPlatformDisplayName, PlatformIcon } from './PlatformIcon.tsx';

export type LocationSaveState = 'idle' | 'preparing' | 'readyToPick' | 'done';
export type DownloadState = 'idle' | 'downloading' | 'background' | 'done';

export interface ActiveItemTransfer {
  mode: 'download' | 'location';
  startedAt: number;
  progress: TransferProgress | null;
}

interface QueueItemRowProps {
  item: ResolvedVideo;
  selectedTicketId: string;
  downloadState: DownloadState;
  locationSaveState: LocationSaveState;
  activeTransfer?: ActiveItemTransfer;
  nowMs: number;
  hasCustomFolder: boolean;
  locationActionMode: 'picker' | 'share' | 'none';
  onSelectFormat: (itemId: string, ticketId: string) => void;
  onDownloadSingle: (item: ResolvedVideo, ticketId: string) => void;
  onSaveToChosenLocation: (item: ResolvedVideo, ticketId: string) => void;
  onRemove: (itemId: string) => void;
}

function formatDuration(sec?: number): string | null {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return null;
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function formatSecondsShort(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0.0s';
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${mins}m ${rem}s`;
  }
  return `${sec.toFixed(1)}s`;
}

function formatBytesCompact(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb.toFixed(1)} MB`;
}

export function QueueItemRow({
  item,
  selectedTicketId,
  downloadState,
  locationSaveState,
  activeTransfer,
  nowMs,
  hasCustomFolder,
  locationActionMode,
  onSelectFormat,
  onDownloadSingle,
  onSaveToChosenLocation,
  onRemove,
}: QueueItemRowProps) {
  const [thumbFailed, setThumbFailed] = useState(false);

  const activeFormat =
    item.formats.find((f) => f.ticketId === selectedTicketId) ?? item.formats[0];
  const durationLabel = formatDuration(item.durationSec);
  const displayFilename = activeFormat ? activeFormat.filename : item.brandedFilename;

  const isTransferActive =
    Boolean(activeTransfer) &&
    (downloadState === 'downloading' || locationSaveState === 'preparing');

  const elapsedSec =
    isTransferActive && activeTransfer
      ? Math.max(0.1, (nowMs - activeTransfer.startedAt) / 1000)
      : 0;
  const transferPercent = activeTransfer?.progress?.percent ?? null;
  const transferEta = activeTransfer?.progress?.etaSec ?? null;
  const loadedBytes = activeTransfer?.progress?.loadedBytes ?? 0;
  const totalBytes = activeTransfer?.progress?.totalBytes ?? null;

  if (item.status === 'error') {
    return (
      <article className="bg-white border border-red-200 rounded-2xl p-4 sm:p-5 flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-red-50 flex items-center justify-center shrink-0">
            <AlertCircle className="w-5 h-5 text-red-600" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span className="font-medium text-slate-700">{getPlatformDisplayName(item.platform)}</span>
              <span aria-hidden="true">·</span>
              <span className="text-red-600 font-medium">មិនអាចទាញយកបាន</span>
            </div>
            <p className="text-sm font-medium text-slate-900 mt-1 leading-relaxed break-words">
              {item.error || 'មិនអាចវិភាគតំណភ្ជាប់នេះបានទេ'}
            </p>
            <p className="font-mono text-xs text-slate-400 truncate mt-1">
              {item.sourceUrl}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onRemove(item.id)}
          aria-label="លុបចេញពីបញ្ជី"
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-xl transition-colors shrink-0 cursor-pointer"
        >
          <Trash2 className="w-4 h-4" aria-hidden="true" />
        </button>
      </article>
    );
  }

  return (
    <article className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4 hover:border-slate-300 transition-colors">
      {/* Top Info Section */}
      <div className="flex items-start gap-3.5 min-w-0">
        <div className="relative w-24 h-16 sm:w-28 sm:h-[68px] rounded-xl overflow-hidden bg-slate-100 shrink-0 flex items-center justify-center">
          {item.thumbnailUrl && !thumbFailed ? (
            <img
              src={item.thumbnailUrl}
              alt={item.title}
              referrerPolicy="no-referrer"
              onError={() => setThumbFailed(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-slate-400">
              <Film className="w-5 h-5" aria-hidden="true" />
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                <PlatformIcon platform={item.platform} className="w-3.5 h-3.5 shrink-0" />
                {getPlatformDisplayName(item.platform)}
              </span>
              {durationLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{durationLabel}</span>
                </>
              )}
              {activeFormat?.filesizeLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{activeFormat.filesizeLabel}</span>
                </>
              )}
            </div>

            <button
              type="button"
              onClick={() => onRemove(item.id)}
              aria-label="លុបចេញពីបញ្ជី"
              title="លុបចេញ"
              className="min-h-[36px] min-w-[36px] -mt-1 -mr-1 inline-flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <h4 className="text-sm sm:text-[15px] font-semibold text-slate-900 mt-1 line-clamp-2 leading-snug">
            {item.title}
          </h4>

          <div className="mt-1.5 flex items-center gap-1.5 text-xs text-slate-500 min-w-0">
            <FileVideo className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
            <span className="font-mono truncate">{displayFilename}</span>
          </div>
        </div>
      </div>

      {/* Active Streaming Progress Bar */}
      {isTransferActive && (
        <div className="pt-1 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-700 inline-flex items-center gap-2">
              <span>
                {activeTransfer?.mode === 'location'
                  ? 'កំពុងរៀបចំឯកសារ'
                  : 'កំពុងទាញយក'}
              </span>
              {transferPercent !== null && (
                <span className="font-mono tabular-nums font-semibold text-blue-700">
                  {transferPercent}%
                </span>
              )}
              {loadedBytes > 0 && (
                <span className="font-mono tabular-nums text-slate-500">
                  {formatBytesCompact(loadedBytes)}
                  {totalBytes !== null ? ` / ${formatBytesCompact(totalBytes)}` : ''}
                </span>
              )}
            </span>

            <span className="font-mono tabular-nums text-slate-600">
              {formatSecondsShort(elapsedSec)}
              {transferEta !== null && transferEta > 0.2
                ? ` · នៅសល់ ~${formatSecondsShort(transferEta)}`
                : ''}
            </span>
          </div>

          {transferPercent !== null ? (
            <progress
              className="velosave-progress h-2"
              value={transferPercent}
              max={100}
              aria-label="ភាគរយទាញយក"
            />
          ) : (
            <progress className="velosave-progress h-2" aria-label="កំពុងទាញយក" />
          )}
        </div>
      )}

      {/* Background Download Confirmation */}
      {!isTransferActive && downloadState === 'background' && (
        <div className="flex items-center gap-2 text-xs font-medium text-emerald-700">
          <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>កំពុងទាញយកក្នុងឧបករណ៍ — អាចចាកចេញពីវេបសាយបាន</span>
        </div>
      )}

      {/* Bottom Controls Bar */}
      <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center gap-2">
        {item.formats.length > 0 && (
          <select
            aria-label={`ជ្រើសរើសគុណភាពសម្រាប់ ${item.title}`}
            value={activeFormat?.ticketId || ''}
            onChange={(e) => onSelectFormat(item.id, e.target.value)}
            disabled={isTransferActive}
            className="min-h-[44px] px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 cursor-pointer disabled:opacity-60 flex-1 min-w-[110px]"
          >
            {item.formats.map((fmt) => (
              <option key={fmt.ticketId} value={fmt.ticketId}>
                {fmt.label}
                {fmt.filesizeLabel ? ` (${fmt.filesizeLabel})` : ''}
              </option>
            ))}
          </select>
        )}

        {activeFormat && (
          <div className="flex items-center gap-2 flex-1 justify-end">
            {locationActionMode !== 'none' && (
              <button
                type="button"
                disabled={locationSaveState === 'preparing' || downloadState === 'downloading'}
                onClick={() => onSaveToChosenLocation(item, activeFormat.ticketId)}
                className={`min-h-[44px] px-3.5 py-2 text-xs font-semibold rounded-xl inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-wait ${
                  locationSaveState === 'readyToPick'
                    ? 'bg-amber-50 text-amber-800 border border-amber-300 hover:bg-amber-100'
                    : locationSaveState === 'done'
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-slate-100 hover:bg-slate-200 text-slate-800'
                }`}
              >
                {locationSaveState === 'preparing' ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                    <span className="font-mono tabular-nums">
                      {transferPercent !== null
                        ? `${transferPercent}% · ${formatSecondsShort(elapsedSec)}`
                        : formatSecondsShort(elapsedSec)}
                    </span>
                  </>
                ) : locationSaveState === 'readyToPick' ? (
                  <>
                    <Share2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>រើសទីតាំង</span>
                  </>
                ) : locationSaveState === 'done' ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>រក្សាទុករួច</span>
                  </>
                ) : locationActionMode === 'share' ? (
                  <>
                    <Share2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>Photos / Files</span>
                  </>
                ) : (
                  <>
                    <FolderOpen className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>រើសទីតាំង</span>
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              disabled={downloadState === 'downloading' || locationSaveState === 'preparing'}
              onClick={() => onDownloadSingle(item, activeFormat.ticketId)}
              className={`min-h-[44px] px-4 py-2 text-xs font-semibold rounded-xl inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-blue-600 disabled:cursor-wait ${
                downloadState === 'done' || downloadState === 'background'
                  ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                  : 'bg-blue-600 hover:bg-blue-700 disabled:bg-blue-500 text-white'
              }`}
            >
              {downloadState === 'downloading' ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span className="font-mono tabular-nums">
                    {transferPercent !== null
                      ? `${transferPercent}% · ${formatSecondsShort(elapsedSec)}`
                      : formatSecondsShort(elapsedSec)}
                  </span>
                </>
              ) : downloadState === 'background' ? (
                <>
                  <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>កំពុងទាញយក (BG)</span>
                </>
              ) : downloadState === 'done' ? (
                <>
                  <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>បានរក្សាទុក</span>
                </>
              ) : (
                <>
                  <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{hasCustomFolder ? 'ទុកក្នុង Folder' : 'ទាញយក'}</span>
                </>
              )}
            </button>
          </div>
        )}
      </div>
    </article>
  );
}
