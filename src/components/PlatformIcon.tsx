import type { Platform } from '../types.ts';

interface PlatformIconProps {
  platform: Platform;
  className?: string;
}

export function PlatformIcon({ platform, className = 'w-5 h-5' }: PlatformIconProps) {
  if (platform === 'youtube') {
    return (
      <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
        <rect x="2" y="5" width="20" height="14" rx="4" fill="#DC2626" />
        <path d="M10 9.5L15.5 12L10 14.5V9.5Z" fill="#FFFFFF" />
      </svg>
    );
  }

  if (platform === 'facebook') {
    return (
      <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="#1877F2" />
        <path
          d="M13.6 12.8H15.8L16.2 10.2H13.6V8.6C13.6 7.8 14 7.3 15 7.3H16.3V5C15.9 4.9 15 4.8 14 4.8C11.8 4.8 10.5 6.1 10.5 8.4V10.2H8.2V12.8H10.5V19.9C11 20 11.5 20 12 20C12.5 20 13.1 20 13.6 19.9V12.8Z"
          fill="#FFFFFF"
        />
      </svg>
    );
  }

  if (platform === 'tiktok') {
    return (
      <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="5" fill="#0F172A" />
        <path
          d="M14.5 6.5C15 7.7 16.1 8.5 17.5 8.7V11C16.3 11 15.2 10.6 14.4 10V14.1C14.4 16.5 12.5 18.2 10.2 18.2C7.9 18.2 6.2 16.4 6.2 14.2C6.2 11.9 8.1 10.2 10.4 10.2C10.7 10.2 11 10.2 11.3 10.3V12.7C11 12.6 10.7 12.5 10.4 12.5C9.4 12.5 8.6 13.2 8.6 14.2C8.6 15.2 9.4 15.9 10.3 15.9C11.4 15.9 12.1 15.1 12.1 13.9V6.5H14.5Z"
          fill="#FFFFFF"
        />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect x="2" y="2" width="20" height="20" rx="5" fill="#1E293B" />
      <path
        d="M14.2 6.5C14.8 7.8 15.9 8.6 17.3 8.8V11.1C16.1 11 15 10.6 14.2 10V14.2C14.2 16.5 12.4 18.2 10.1 18.2C7.9 18.2 6.3 16.5 6.3 14.3C6.3 12.1 8 10.4 10.2 10.4C10.5 10.4 10.8 10.4 11.1 10.5V12.8C10.8 12.7 10.5 12.6 10.2 12.6C9.3 12.6 8.6 13.3 8.6 14.3C8.6 15.2 9.3 15.9 10.2 15.9C11.3 15.9 11.9 15.1 11.9 14V6.5H14.2Z"
        fill="#38BDF8"
      />
    </svg>
  );
}

export function getPlatformDisplayName(platform: Platform): string {
  switch (platform) {
    case 'youtube':
      return 'YouTube';
    case 'facebook':
      return 'Facebook';
    case 'tiktok':
      return 'TikTok';
    case 'douyin':
      return 'Douyin';
  }
}
