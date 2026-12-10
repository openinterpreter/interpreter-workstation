export interface AxBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AxElementTarget {
  app: string;
  pid: number;
  windowId: number | string;
  title?: string;
  snapshotId?: string | null;
  targetIdentity?: Record<string, unknown>;
}

export interface AxElementRef {
  ref: string;
  elementIndex: number;
  role: string;
  label: string;
  value?: string | null;
  actions?: string[];
  bounds: AxBounds;
  coordinateSpace: 'screen_points';
  rawLine: string;
  target?: AxElementTarget;
}

export interface AxElementFilter {
  region?: AxBounds | null;
  role?: string;
  query?: string;
  interactiveOnly?: boolean;
  maxElements?: number;
}

export interface AxElementListResult {
  source: 'cua-driver';
  target: AxElementTarget & {
    title: string;
    bounds?: AxBounds | null;
  };
  coordinateSpace: 'screen_points';
  snapshotTurnId?: number;
  snapshotElementCount?: number;
  region: AxBounds | null;
  filter?: {
    role?: string;
    query?: string;
    interactiveOnly?: boolean;
    maxElements?: number;
  };
  elements: AxElementRef[];
}
