export interface ComputerUseStep {
  toolCallId: string;
  toolName: string;
  appName: string;
  windowTitle?: string;
  actionLabel: string;
  status: 'loading' | 'complete' | 'error';
  screenshotPath?: string;
  screenshotDataUrl?: string;
  argsSummary?: string;
  outputText?: string;
  errorMessage?: string;
  durationMs?: number | null;
}

export interface ComputerUseArtifactData {
  id: string;
  appName: string;
  windowTitle?: string;
  steps: ComputerUseStep[];
  latestScreenshotPath?: string;
  latestScreenshotDataUrl?: string;
  activeStepIndex: number;
}
