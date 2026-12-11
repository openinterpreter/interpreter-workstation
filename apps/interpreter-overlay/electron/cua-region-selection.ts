import { parseCuaUiElementsText } from '../../../server/tools/builtin-tools/cua-driver/axTree';
import { callTool as callInterpreterTool } from '../../../server/handlers/toolServers';
import type { ToolCallResponse } from '../../../server/tools/toolTypes';
import type { OverlaySelectionElement } from '../shared/ipc.js';
import type { Bounds, DisplayInfo } from '../shared/types.js';
import { intersectBounds, toLocalBounds } from '../shared/scope.js';
import { buildOverlayToolManagerIdentity } from './overlay-tool-identity.js';

export type OverlayCuaRegionCallTool = (
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  saveToDisk: boolean | undefined,
  toolContext: {
    callerTabId: string;
    workspace?: string;
    profileId?: string;
    overlayUserSelectedRegion?: boolean;
  },
  options?: {
    includeHiddenBuiltins?: boolean;
  },
) => Promise<unknown>;

interface CuaUiElementRef {
  elementIndex: number;
  role: string;
  bounds: Bounds;
  label: string;
  displayLabel?: string;
}

function toolResultText(result: unknown): string {
  if (!result || typeof result !== 'object') {
    return String(result ?? '');
  }
  const content = (result as ToolCallResponse).content;
  if (!Array.isArray(content)) {
    return JSON.stringify(result);
  }
  return content
    .map((item) => item.type === 'text' ? item.text ?? '' : '')
    .filter(Boolean)
    .join('\n');
}

export function parseCuaUiElementsResponseForTest(text: string): CuaUiElementRef[] {
  return parseCuaUiElementsResponse(text);
}

function parseCuaUiElementsResponse(text: string): CuaUiElementRef[] {
  return parseCuaUiElementsText(text).map((item) => ({
    elementIndex: item.elementIndex,
    role: item.role,
    bounds: item.bounds,
    label: item.rawLine,
  }));
}

export async function loadCuaRegionSelectionElements(params: {
  agentId: string;
  workspacePath: string | null;
  profileId: string | null;
  appName: string;
  targetIdentity?: Record<string, unknown>;
  regionBounds: Bounds;
  display: DisplayInfo;
  overlayUserSelectedRegion?: boolean;
  callTool?: OverlayCuaRegionCallTool;
}): Promise<OverlaySelectionElement[]> {
  const toolContext = {
    ...buildOverlayToolManagerIdentity({
      agentId: params.agentId,
      workspacePath: params.workspacePath,
      profileId: params.profileId,
    }),
    ...(params.overlayUserSelectedRegion === true ? { overlayUserSelectedRegion: true } : {}),
  };
  const result = await (params.callTool ?? callInterpreterTool)(
    'builtin-cua-driver',
    'get_ui_elements',
    {
      app: params.appName,
      x: params.regionBounds.x,
      y: params.regionBounds.y,
      width: params.regionBounds.width,
      height: params.regionBounds.height,
      ...(params.targetIdentity ? { target_identity: params.targetIdentity } : {}),
    },
    undefined,
    toolContext,
    { includeHiddenBuiltins: true },
  );
  const text = toolResultText(result);
  if (result && typeof result === 'object' && (result as ToolCallResponse).isError === true) {
    throw new Error(text);
  }

  return parseCuaUiElementsResponse(text)
    .map((element): OverlaySelectionElement | null => {
      const clipped = intersectBounds(element.bounds, params.display.boundsDIP);
      if (!clipped) {
        return null;
      }
      return {
        id: `element_index:${element.elementIndex}`,
        role: element.role,
        label: element.label,
        bounds: toLocalBounds(clipped, params.display.boundsDIP),
        nativeCua: {
          app: params.appName,
          elementIndex: element.elementIndex,
          targetIdentity: params.targetIdentity ? { ...params.targetIdentity } : undefined,
        },
      };
    })
    .filter((element): element is OverlaySelectionElement => element !== null);
}
