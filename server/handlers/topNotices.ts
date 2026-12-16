import * as configStore from '../configStore';
import type { TopNotice } from '../../shared/types/topNotices';

export const SIMPLE_WHATS_NEW_NOTICE_ID = 'simple-whats-new';
export const SIMPLE_WHATS_NEW_VERSION = '0.2.280';

// Release announcements now flow exclusively through shared/changelog.json and
// the version-diff What's New modal (`whatsNew.getState`).
const TOP_NOTICES: TopNotice[] = [];

export async function listTopNotices(): Promise<{ notices: TopNotice[] }> {
  return { notices: [] };
}

export async function dismissTopNotice(noticeId: string): Promise<{
  success: boolean;
  dismissedVersion: string;
}> {
  const notice = TOP_NOTICES.find((candidate) => candidate.id === noticeId);
  if (!notice) {
    await configStore.setDismissedTopNoticeVersion(noticeId, SIMPLE_WHATS_NEW_VERSION);
    return {
      success: true,
      dismissedVersion: SIMPLE_WHATS_NEW_VERSION,
    };
  }

  await configStore.setDismissedTopNoticeVersion(notice.id, notice.version);
  return {
    success: true,
    dismissedVersion: notice.version,
  };
}
