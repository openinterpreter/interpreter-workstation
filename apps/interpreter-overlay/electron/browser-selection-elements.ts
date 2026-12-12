import type {
  BrowserControlBrowserTab,
  BrowserControlPageElement,
  BrowserControlPageElementFrame,
  BrowserControlPageElementInventory,
  BrowserControlStatus,
} from '../../../shared/types/browserControl';
import type { OverlayContextItem, OverlayRegionContextItem, OverlaySelectionElement } from '../shared/ipc.js';
import { intersectBounds, toLocalBounds } from '../shared/scope.js';
import { buildCurrentSelectionContext, type OverlayTargetIdentity } from '../shared/target-identity.js';
import type { Bounds, DisplayInfo } from '../shared/types.js';

export interface SelectedBrowserTabForOverlayTarget {
  tabRef: string;
  chromeTabId: number;
  targetId: string | null;
  controlState: BrowserControlBrowserTab['controlState'];
  profileId: string;
  extensionStableKey: string | null;
  windowId: number;
  url: string;
  title: string;
}

function windowBoundsIoU(left: Bounds, right: Bounds): number {
  const x1 = Math.max(left.x, right.x);
  const y1 = Math.max(left.y, right.y);
  const x2 = Math.min(left.x + left.width, right.x + right.width);
  const y2 = Math.min(left.y + left.height, right.y + right.height);
  if (x2 <= x1 || y2 <= y1) {
    return 0;
  }
  const interArea = (x2 - x1) * (y2 - y1);
  const leftArea = Math.max(1, left.width * left.height);
  const rightArea = Math.max(1, right.width * right.height);
  return interArea / Math.max(1, leftArea + rightArea - interArea);
}

function normalizeTitleForMatch(value: string): string {
  return value.trim().toLowerCase();
}

export function selectActiveBrowserTabForOverlayTarget(
  status: BrowserControlStatus,
  target: { ownerName: string; title: string; bounds: Bounds },
): SelectedBrowserTabForOverlayTarget | null {
  const label = `${target.ownerName} ${target.title}`;
  if (!/\b(google chrome|chrome|chromium|brave browser|brave|microsoft edge|edge)\b/i.test(label)) {
    return null;
  }
  const normalizedTargetTitle = normalizeTitleForMatch(target.title);
  let bestCandidate: { score: number; result: SelectedBrowserTabForOverlayTarget } | null = null;

  for (const connection of status.connections) {
    const windowCandidates = connection.browserWindows.length > 0
      ? connection.browserWindows
      : connection.focusedWindow
        ? [connection.focusedWindow]
        : [];
    for (const win of windowCandidates) {
      const activeTab = win.tabs.find((candidate) => candidate.active) ?? win.tabs[0];
      if (!activeTab) continue;
      let score = win.focused ? 0.5 : 0;
      if (win.bounds && target.bounds.width > 0 && target.bounds.height > 0) {
        const winBounds: Bounds = {
          x: win.bounds.left,
          y: win.bounds.top,
          width: win.bounds.width,
          height: win.bounds.height,
        };
        const iou = windowBoundsIoU(winBounds, target.bounds);
        const dx = (winBounds.x + winBounds.width / 2) - (target.bounds.x + target.bounds.width / 2);
        const dy = (winBounds.y + winBounds.height / 2) - (target.bounds.y + target.bounds.height / 2);
        const centerDist = Math.hypot(dx, dy);
        score += iou * 10 + Math.max(0, 2 - centerDist / 100);
      }
      const tabTitle = normalizeTitleForMatch(activeTab.title);
      if (tabTitle && normalizedTargetTitle && (normalizedTargetTitle === tabTitle || normalizedTargetTitle.includes(tabTitle))) {
        score += 3;
      }
      const result: SelectedBrowserTabForOverlayTarget = {
        tabRef: activeTab.tabRef,
        chromeTabId: activeTab.chromeTabId,
        targetId: activeTab.targetId ?? null,
        controlState: activeTab.controlState,
        profileId: connection.profileId,
        extensionStableKey: connection.stableKey ?? null,
        windowId: activeTab.windowId,
        url: activeTab.url,
        title: activeTab.title,
      };
      if (!bestCandidate || score > bestCandidate.score) {
        bestCandidate = { score, result };
      }
    }

    if (windowCandidates.length === 0 && connection.activeTab) {
      const tab = connection.activeTab;
      const result: SelectedBrowserTabForOverlayTarget = {
        tabRef: tab.tabRef,
        chromeTabId: tab.chromeTabId,
        targetId: tab.targetId ?? null,
        controlState: tab.controlState,
        profileId: connection.profileId,
        extensionStableKey: connection.stableKey ?? null,
        windowId: tab.windowId,
        url: tab.url,
        title: tab.title,
      };
      if (!bestCandidate) {
        bestCandidate = { score: 0, result };
      }
    }
  }
  return bestCandidate?.result ?? null;
}

export function computeBrowserViewportRegionBounds(
  absoluteBounds: Bounds,
  viewportScreenBounds: Bounds | null | undefined,
): Bounds | null {
  if (!viewportScreenBounds || viewportScreenBounds.width <= 0 || viewportScreenBounds.height <= 0) {
    return null;
  }
  const intersected = intersectBounds(absoluteBounds, viewportScreenBounds);
  if (!intersected) {
    return null;
  }
  return {
    x: Math.round(intersected.x - viewportScreenBounds.x),
    y: Math.round(intersected.y - viewportScreenBounds.y),
    width: Math.round(intersected.width),
    height: Math.round(intersected.height),
  };
}

function browserElementLabel(element: BrowserControlPageElement): string {
  return element.name.trim()
    || element.value?.trim()
    || element.text.trim()
    || element.tagName;
}

function browserElementAbsoluteBounds(
  frame: BrowserControlPageElementFrame,
  element: BrowserControlPageElement,
): Bounds | null {
  const viewportBounds = frame.viewport.screenBounds;
  if (!viewportBounds) {
    return null;
  }
  const absoluteBounds = {
    x: viewportBounds.x + element.bounds.x,
    y: viewportBounds.y + element.bounds.y,
    width: element.bounds.width,
    height: element.bounds.height,
  };
  return intersectBounds(absoluteBounds, viewportBounds);
}

function buildBrowserPageTargetIdentity(input: {
  tabRef: string;
  chromeTabId: number;
  browserWindowId: number | null;
  browserProfilePolicyId: string;
  frame: BrowserControlPageElementFrame;
  origin: string | null;
}): Record<string, unknown> {
  return {
    kind: 'browser-page',
    browser_profile_policy_id: input.browserProfilePolicyId,
    tab_ref: input.tabRef,
    chrome_tab_id: input.chromeTabId,
    browser_window_id: input.browserWindowId,
    frame_id: input.frame.frameId,
    chrome_document_id: input.frame.chromeDocumentId,
    document_revision: input.frame.documentRevision,
    origin: input.origin,
    url: input.frame.url,
    coordinate_space: 'browser-viewport-css-px',
    ref_lifetime: 'current_document_revision',
    ref_invalidation_rules: [
      'browser_profile_mismatch',
      'browser_tab_mismatch',
      'browser_frame_mismatch',
      'browser_document_revision_mismatch',
    ],
  };
}

function boundsApproximatelyEqual(left: Bounds, right: Bounds): boolean {
  return Math.abs(left.x - right.x) < 1
    && Math.abs(left.y - right.y) < 1
    && Math.abs(left.width - right.width) < 1
    && Math.abs(left.height - right.height) < 1;
}

export function buildOverlayBrowserSelectionElements(input: {
  display: DisplayInfo;
  absoluteBounds: Bounds;
  inventory: BrowserControlPageElementInventory;
  browserWindowId?: number | null;
}): OverlaySelectionElement[] {
  const selectableElements: OverlaySelectionElement[] = [];
  for (const frame of input.inventory.frames) {
    for (const element of frame.elements) {
      const absoluteElementBounds = browserElementAbsoluteBounds(frame, element);
      if (!absoluteElementBounds || !intersectBounds(absoluteElementBounds, input.absoluteBounds)) {
        continue;
      }
      const clippedToDisplay = intersectBounds(absoluteElementBounds, input.display.boundsDIP);
      if (!clippedToDisplay) {
        continue;
      }
      selectableElements.push({
        id: element.refId,
        role: element.role,
        label: browserElementLabel(element),
        bounds: toLocalBounds(clippedToDisplay, input.display.boundsDIP),
        browser: {
          tabRef: input.inventory.tabRef,
          chromeTabId: input.inventory.chromeTabId,
          browserWindowId: input.browserWindowId ?? null,
          frameId: frame.frameId,
          chromeDocumentId: frame.chromeDocumentId,
          refId: element.refId,
          browserProfilePolicyId: input.inventory.browserProfilePolicyId,
          documentRevision: frame.documentRevision,
          origin: input.inventory.origin,
          url: frame.url,
          targetIdentity: buildBrowserPageTargetIdentity({
            tabRef: input.inventory.tabRef,
            chromeTabId: input.inventory.chromeTabId,
            browserWindowId: input.browserWindowId ?? null,
            browserProfilePolicyId: input.inventory.browserProfilePolicyId,
            frame,
            origin: input.inventory.origin,
          }),
        },
      });
    }
  }
  return selectableElements;
}

export function mergeBrowserSelectionIntoTargetContextItems(input: {
  contextItems: OverlayContextItem[];
  absoluteBounds: Bounds;
  browser: OverlayTargetIdentity['browser'];
  selectableElements: OverlaySelectionElement[];
  previewText: string | null;
}): OverlayContextItem[] {
  return input.contextItems.map((item) => {
    if (
      item.kind !== 'region'
      || item.role !== 'target'
      || !boundsApproximatelyEqual(item.bounds, input.absoluteBounds)
    ) {
      return item;
    }

    const targetIdentity = input.browser
      ? {
          ...item.targetIdentity,
          browser: input.browser,
          document: {
            id: input.browser.tabId === null ? null : String(input.browser.tabId),
            title: input.browser.title,
            url: input.browser.url,
            filePath: null,
            appSpecificId: input.browser.tabId,
          },
        }
      : item.targetIdentity;
    const updatedItem: OverlayRegionContextItem = {
      ...item,
      targetIdentity,
      previewText: input.previewText,
      selectableElements: input.selectableElements,
      snapshot: buildCurrentSelectionContext({
        targetIdentity,
        contextItemIds: item.snapshot.contextItemIds.length > 0
          ? item.snapshot.contextItemIds
          : [item.id],
        selectableRefs: input.selectableElements.map((element) => ({
          id: element.id,
          role: element.role,
          label: element.label,
          bounds: { ...element.bounds },
          nativeCua: element.nativeCua
            ? {
                app: element.nativeCua.app,
                elementIndex: element.nativeCua.elementIndex,
                targetIdentity: element.nativeCua.targetIdentity
                  ? { ...element.nativeCua.targetIdentity }
                  : undefined,
              }
            : undefined,
          browser: element.browser ? { ...element.browser } : undefined,
        })),
      }),
    };
    return updatedItem;
  });
}
