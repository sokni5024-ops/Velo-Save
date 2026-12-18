export type Platform = 'youtube' | 'facebook' | 'tiktok' | 'douyin';

export interface VideoFormatOption {
  quality: string;
  label: string;
  ext: string;
  filename: string;
  ticketId: string;
  filesizeLabel?: string;
}

export interface ResolvedVideo {
  id: string;
  sourceUrl: string;
  platform: Platform;
  title: string;
  author?: string;
  durationSec?: number;
  thumbnailUrl?: string;
  brandedFilename: string;
  formats: VideoFormatOption[];
  status: 'ready' | 'error';
  error?: string;
}

export interface ResolveBatchResponse {
  items: ResolvedVideo[];
}

export interface EpisodeLinkItem {
  id: string;
  sequenceNumber: number;
  formattedNumber: string;
  parsedEpisodeNumber: number | null;
  seasonNumber: number;
  seasonTitle: string;
  title: string;
  url: string;
  platform: Platform;
  durationSec?: number;
  thumbnailUrl?: string;
  resolvedVideo?: ResolvedVideo;
}

export interface ExtractEpisodesResponse {
  seriesTitle: string;
  platform: Platform;
  sourceUrl: string;
  totalCount: number;
  detectedNumberedCount: number;
  sourceKind?: 'playlist' | 'profile' | 'episode';
  detectedSeriesKeyword?: string;
  episodes: EpisodeLinkItem[];
  error?: string;
}
