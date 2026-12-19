export const GOAL_CLEAR_UNAVAILABLE = 'Clearing a goal is unavailable because it could remove a newer goal.';

// Match the entire raw command before any overlay attribution or context is added.
export function isGoalClearCommand(text: string): boolean {
  return /^\/goal\s+clear$/iu.test(text.trim());
}
