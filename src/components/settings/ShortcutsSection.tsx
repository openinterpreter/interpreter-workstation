import { Fragment } from 'react';
import { getRuntimeSystemInfo } from '@/ipc';
import {
  WORKSTATION_SHORTCUT_CATEGORIES,
  WORKSTATION_SHORTCUT_LIST,
  formatShortcutToken,
} from '../../../shared/shortcuts';

export function ShortcutsSectionContent() {
  const platform = getRuntimeSystemInfo().platform;

  return (
    <div className="divide-y divide-[color:var(--border)]">
      {WORKSTATION_SHORTCUT_CATEGORIES.map((category) => {
        const items = WORKSTATION_SHORTCUT_LIST.filter(
          (shortcut) => shortcut.category === category.id,
        );
        if (items.length === 0) return null;

        return (
          <div key={category.id} className="py-4 first:pt-4 last:pb-4">
            <div className="mb-2.5 text-[11px] font-medium uppercase tracking-[0.04em] text-muted-foreground/75">
              {category.label}
            </div>
            <div className="space-y-2.5">
              {items.map((item) => (
                <div
                  key={item.id}
                  data-shortcut-id={item.id}
                  className="flex items-center justify-between gap-4"
                >
                  <div className="min-w-0">
                    <div className="text-ui-sm font-medium text-foreground">
                      {item.label}
                    </div>
                    <div className="text-[12px] text-muted-foreground">
                      {item.description}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.tokens.map((token, index) => (
                      <Fragment key={`${item.id}-${index}`}>
                        <kbd className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-[6px] border border-[color:color-mix(in_srgb,var(--border)_85%,transparent)] bg-[color:color-mix(in_srgb,var(--foreground)_5%,transparent)] px-1.5 font-mono text-[11px] font-medium leading-none text-foreground/85">
                          {formatShortcutToken(token, platform)}
                        </kbd>
                      </Fragment>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
