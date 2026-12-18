export interface FileSystemWritableFileStreamLike {
  write: (data: Blob | BufferSource | string) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

export interface FileSystemFileHandleLike {
  name: string;
  createWritable: () => Promise<FileSystemWritableFileStreamLike>;
}

export interface FileSystemDirectoryHandleLike {
  name: string;
  getFileHandle: (
    name: string,
    options?: { create?: boolean }
  ) => Promise<FileSystemFileHandleLike>;
}

interface SavePickerWindow extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{
      description?: string;
      accept: Record<string, string[]>;
    }>;
  }) => Promise<FileSystemFileHandleLike>;
  showDirectoryPicker?: (options?: {
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandleLike>;
}

export interface TransferProgress {
  loadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  elapsedSec: number;
  etaSec: number | null;
  bytesPerSec: number;
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && typeof (window as SavePickerWindow).showDirectoryPicker === 'function';
}

export function supportsSaveFilePicker(): boolean {
  return typeof window !== 'undefined' && typeof (window as SavePickerWindow).showSaveFilePicker === 'function';
}

export function isLikelyMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

export function isLikelyIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function supportsFileShareSheet(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    isLikelyMobileDevice()
  );
}

export async function pickSaveDirectory(): Promise<FileSystemDirectoryHandleLike | null> {
  const picker = (window as SavePickerWindow).showDirectoryPicker;
  if (!picker) return null;
  try {
    return await picker({ mode: 'readwrite' });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return null;
    throw err;
  }
}

async function readResponseWithProgress(
  response: Response,
  onProgress?: (progress: TransferProgress) => void
): Promise<Blob> {
  const contentLengthHeader = response.headers.get('content-length');
  const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  const totalBytes = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : null;
  const startedAt = performance.now();
  const mimeType = response.headers.get('content-type') || 'application/octet-stream';

  if (!response.body) {
    const blob = await response.blob();
    const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
    onProgress?.({
      loadedBytes: blob.size,
      totalBytes: blob.size,
      percent: 100,
      elapsedSec,
      etaSec: 0,
      bytesPerSec: blob.size / elapsedSec,
    });
    return blob;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let loadedBytes = 0;
  let lastEmitAt = 0;

  const emitProgress = (force: boolean) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastEmitAt < 90) return;
    lastEmitAt = now;
    const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
    const bytesPerSec = loadedBytes / elapsedSec;
    const percent = totalBytes !== null ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : null;
    const etaSec =
      totalBytes !== null && bytesPerSec > 0
        ? Math.max(0, (totalBytes - loadedBytes) / bytesPerSec)
        : null;
    onProgress({
      loadedBytes,
      totalBytes,
      percent,
      elapsedSec,
      etaSec,
      bytesPerSec,
    });
  };

  emitProgress(true);

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value as Uint8Array<ArrayBuffer>);
      loadedBytes += value.byteLength;
      emitProgress(false);
    }
  }

  const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
  onProgress?.({
    loadedBytes,
    totalBytes: totalBytes ?? loadedBytes,
    percent: 100,
    elapsedSec,
    etaSec: 0,
    bytesPerSec: loadedBytes / elapsedSec,
  });

  return new Blob(chunks, { type: mimeType });
}

export async function saveTicketToDirectory(
  dirHandle: FileSystemDirectoryHandleLike,
  ticketId: string,
  filename: string,
  onProgress?: (progress: TransferProgress) => void
): Promise<void> {
  const response = await fetch(`/api/download?id=${encodeURIComponent(ticketId)}`);
  if (!response.ok) {
    throw new Error('Download stream failed');
  }
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    const blob = await readResponseWithProgress(response, onProgress);
    await writable.write(blob);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

export async function saveTicketViaFilePicker(
  ticketId: string,
  filename: string,
  ext: string,
  onProgress?: (progress: TransferProgress) => void
): Promise<'saved' | 'cancelled'> {
  const picker = (window as SavePickerWindow).showSaveFilePicker;
  if (!picker) {
    throw new Error('Save picker unavailable');
  }

  let fileHandle: FileSystemFileHandleLike;
  try {
    const isAudio = ext === 'm4a' || ext === 'mp3';
    fileHandle = await picker({
      suggestedName: filename,
      types: [
        isAudio
          ? { description: 'Audio File', accept: { 'audio/mp4': ['.m4a'], 'audio/mpeg': ['.mp3'] } }
          : { description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } },
      ],
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return 'cancelled';
    }
    throw err;
  }

  const response = await fetch(`/api/download?id=${encodeURIComponent(ticketId)}`);
  if (!response.ok) {
    throw new Error('Download stream failed');
  }
  const writable = await fileHandle.createWritable();
  try {
    const blob = await readResponseWithProgress(response, onProgress);
    await writable.write(blob);
    await writable.close();
    return 'saved';
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

export function triggerDirectBrowserDownload(ticketId: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = `/api/download?id=${encodeURIComponent(ticketId)}`;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export async function downloadTicketWithProgress(
  ticketId: string,
  filename: string,
  onProgress?: (progress: TransferProgress) => void
): Promise<void> {
  const response = await fetch(`/api/download?id=${encodeURIComponent(ticketId)}`);
  if (!response.ok) {
    throw new Error('Download stream failed');
  }

  const contentLengthHeader = response.headers.get('content-length');
  const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  // Avoid buffering huge files (>300 MB) in browser JS memory
  if (Number.isFinite(parsedLength) && parsedLength > 300 * 1024 * 1024) {
    await response.body?.cancel().catch(() => {});
    triggerDirectBrowserDownload(ticketId, filename);
    return;
  }

  const blob = await readResponseWithProgress(response, onProgress);
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 60000);
}

export async function fetchTicketAsFile(
  ticketId: string,
  filename: string,
  ext: string,
  onProgress?: (progress: TransferProgress) => void
): Promise<File> {
  const response = await fetch(`/api/download?id=${encodeURIComponent(ticketId)}`);
  if (!response.ok) {
    throw new Error('Download stream failed');
  }
  const blob = await readResponseWithProgress(response, onProgress);
  const fallbackMime = ext === 'mp3' ? 'audio/mpeg' : ext === 'm4a' ? 'audio/mp4' : 'video/mp4';
  return new File([blob], filename, { type: blob.type || fallbackMime });
}

export async function registerBackgroundServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    return null;
  }
}

export async function requestScreenWakeLock(): Promise<() => void> {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return () => {};
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    return () => {
      sentinel.release().catch(() => {});
    };
  } catch {
    return () => {};
  }
}
