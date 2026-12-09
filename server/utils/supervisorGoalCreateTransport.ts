import express, { type Express } from 'express';

/** Mount before the default JSON parser. The 1 MiB document and trimmed
 * 4,000-character objective can each expand sixfold in JSON, leaving 4,544
 * bytes for the creation ID, predecessor and framing. Decode limits and
 * predecessor validation still belong to Goal creation itself. */
export function mountSupervisorGoalCreateParser(app: Express): void {
  app.post('/api/interpreter-peer/threads/:threadId/goal/create',
    express.json({ limit: 6_320_000 }));
}
