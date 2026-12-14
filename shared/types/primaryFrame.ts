/** Exact workspace + Primary (including a pending first turn), canonical
 * directory and project metadata ID. Never resolve an old frame by selection. */
export type PrimaryFrame = Readonly<{ key: string; path: string; revision: string }>;
export type FrameRequest = { type: string; key?: unknown; value?: unknown; expected?: unknown };
