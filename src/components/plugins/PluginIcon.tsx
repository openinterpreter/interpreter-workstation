import { useState } from 'react';
import {
  AudioLines,
  Blocks,
  FileSpreadsheet,
  Film,
  Mail,
  Monitor,
  Plug,
  Sparkles,
} from 'lucide-react';
import type { PluginIconKey, UnifiedPlugin } from '../../utils/pluginsCatalog';
import { getFaviconUrl } from '../tools/mcpStoreData';
import {
  ChromeIcon,
  GoogleIcon,
  TelegramIcon,
  WhatsAppIcon,
} from '../icons/BrandIcons';
import { cn } from '@/lib/utils';

function GitHubGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.11.78-.25.78-.55 0-.27-.01-1.17-.02-2.12-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.23-1.28-5.23-5.69 0-1.26.45-2.29 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.17 1.18a10.97 10.97 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.59.23 2.76.11 3.05.74.8 1.18 1.83 1.18 3.09 0 4.42-2.69 5.39-5.25 5.68.41.35.78 1.05.78 2.13 0 1.54-.01 2.78-.01 3.16 0 .31.21.67.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

function renderBuiltinGlyph(iconKey: PluginIconKey, iconClassName: string) {
  switch (iconKey) {
    case 'office-documents':
      return <FileSpreadsheet className={iconClassName} aria-hidden="true" />;
    case 'browser-control':
      return <ChromeIcon className={iconClassName} aria-hidden="true" />;
    case 'computer-use':
      return <Monitor className={iconClassName} aria-hidden="true" />;
    case 'audio-transcription':
      return <AudioLines className={iconClassName} aria-hidden="true" />;
    case 'media-studio':
      return <Film className={iconClassName} aria-hidden="true" />;
    case 'google':
      return <GoogleIcon className={iconClassName} aria-hidden="true" />;
    case 'mail':
      return <Mail className={iconClassName} aria-hidden="true" />;
    case 'whatsapp':
      return <WhatsAppIcon className={iconClassName} aria-hidden="true" />;
    case 'telegram':
      return <TelegramIcon className={iconClassName} aria-hidden="true" />;
    case 'github':
      return <GitHubGlyph className={iconClassName} />;
    case 'skill':
      return <Sparkles className={iconClassName} aria-hidden="true" />;
    case 'connector':
      return <Plug className={iconClassName} aria-hidden="true" />;
    case 'plugin':
      return <Blocks className={iconClassName} aria-hidden="true" />;
  }
}

export function PluginIcon({
  plugin,
  size = 'md',
}: {
  plugin: Pick<
    UnifiedPlugin,
    'name' | 'iconKey' | 'domain' | 'logoUrl' | 'logoUrlDark' | 'composerIconUrl'
  >;
  size?: 'md' | 'lg';
}) {
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(() => new Set());

  const primaryLogo = plugin.logoUrl || plugin.composerIconUrl || (plugin.domain ? getFaviconUrl(plugin.domain, 128) : undefined);
  const darkLogo = plugin.logoUrlDark || primaryLogo;

  const markFailed = (url: string) => {
    setFailedUrls((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      return next;
    });
  };

  const lightFailed = !primaryLogo || failedUrls.has(primaryLogo);
  const darkFailed = !darkLogo || failedUrls.has(darkLogo);

  const boxClass = size === 'lg' ? 'size-11 rounded-[12px]' : 'size-9 rounded-[10px]';
  const glyphClass = size === 'lg' ? 'size-5 text-foreground/85' : 'size-4 text-foreground/85';
  const imgClass = size === 'lg' ? 'size-6 rounded-[6px] object-contain' : 'size-5 rounded-[4px] object-contain';

  const hasCustomBuiltinVector = plugin.iconKey !== 'plugin' && plugin.iconKey !== 'connector';
  const showImage = !hasCustomBuiltinVector && Boolean(primaryLogo) && !(lightFailed && darkFailed);

  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden',
        boxClass,
      )}
      style={{
        background: 'var(--oa-bg-input)',
        border: 'var(--border-width) solid var(--oa-border)',
      }}
    >
      {showImage ? (
        <>
          {primaryLogo && !lightFailed ? (
            <img
              src={primaryLogo}
              alt={`${plugin.name} icon`}
              className={cn(imgClass, darkLogo && darkLogo !== primaryLogo ? 'dark:hidden' : '')}
              onError={() => markFailed(primaryLogo)}
            />
          ) : null}
          {darkLogo && darkLogo !== primaryLogo && !darkFailed ? (
            <img
              src={darkLogo}
              alt={`${plugin.name} icon`}
              className={cn('hidden dark:block', imgClass)}
              onError={() => markFailed(darkLogo)}
            />
          ) : null}
          {lightFailed && darkFailed ? renderBuiltinGlyph(plugin.iconKey, glyphClass) : null}
        </>
      ) : (
        renderBuiltinGlyph(plugin.iconKey, glyphClass)
      )}
    </div>
  );
}
