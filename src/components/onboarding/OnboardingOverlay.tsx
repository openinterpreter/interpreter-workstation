/**
 * OnboardingOverlay
 *
 * Full-screen overlay at z-50 that orchestrates onboarding.
 * Renders streamlined setup steps: Name, Privacy, Overlay, Chrome Extension,
 * Plugins, Models, Credits (conditional), Stay Connected, and Feedback.
 */

import { useState, useEffect, useCallback, useMemo, useRef, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useWindowsSandboxNeeded } from '../../hooks/useWindowsSandboxState';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';

import { OnboardingProvider, useOnboarding } from './OnboardingContext';
import { useEnvironmentDetection } from './hooks/useEnvironmentDetection';
import { useOnboardingNavigation } from './hooks/useOnboardingNavigation';
import { NavigationFooter } from './components/NavigationFooter';
import {
  ENABLED_ONBOARDING_STEP_INDICES,
  hostOnboardingStepIndices,
  getOnboardingStepId,
  getOnboardingStepTelemetryName,
  ONBOARDING_STEP_INDEX,
  resolveNextIncompleteOnboardingStepIndex,
  TOTAL_ONBOARDING_STEPS,
} from './onboardingSteps';

// Screens
import { NameScreen } from './screens/NameScreen';
import { OrganizationScreen } from './screens/OrganizationScreen';
import { isRemoteWorkstationHost, isWorkstationReadOnly } from '../../remote/workstationConnection';
import { PrivacyScreen } from './screens/PrivacyScreen';
import { ComputerUseOnboardingScreen } from './screens/ComputerUseOnboardingScreen';
import { OverlayPermissionsScreen } from './screens/OverlayPermissionsScreen';
import { WindowsSandboxSetupScreen } from './screens/WindowsSandboxSetupScreen';
import { ChromeExtensionScreen } from './screens/ChromeExtensionScreen';
import { PluginsOnboardingScreen } from './screens/PluginsOnboardingScreen';
import { ModelSetupScreen } from './screens/ModelSetupScreen';
import { InterpreterCreditsLoadedScreen } from './screens/InterpreterCreditsLoadedScreen';
import { StayConnectedScreen } from './screens/StayConnectedScreen';
import { FeedbackScreen } from './screens/FeedbackScreen';
import { SimpleBrowserSetupScreen } from './screens/SimpleBrowserSetupScreen';
import { SimpleWhatsAppSetupScreen } from './screens/SimpleWhatsAppSetupScreen';
import { SimpleMcpSetupScreen } from './screens/SimpleMcpSetupScreen';
import { discoverSimpleMcps, shouldShowSimpleMcpStep, type SimpleMcpSummary } from './simpleSetupDiscovery';
import { useInterpreterTokenUsage } from '../../hooks/useInterpreterTokenUsage';
import type { ProfilesResponse } from '../../api';
import type { UsageBreakdownSummaryResponse } from '../../../shared/types/usageBreakdown';
import { INTERPRETER_STARTER_CREDITS } from '../../../shared/constants/interpreter-plans';
import { buildOnboardingImportedToolSummary } from '../../../shared/types/onboardingState';

// API / IPC
import { getOnboardingState, setOnboardingState, setUserName, getUserName, getProfiles } from '../../api';
import {
  telemetry as telemetryIpc,
  userEmail as userEmailIpc,
  newsletter as newsletterIpc,
  theme as themeIpc,
  workspace as workspaceIpc,
  showContextMenu,
  getHostCapabilities,
  getRuntimeSystemInfo,
  type ContextMenuItem,
} from '../../ipc';
import { useAuth } from '../../contexts/AuthContext';
import { distributionProductConfig, hasNewsletter } from '../../../shared/productConfig';

const TOTAL_STEPS = TOTAL_ONBOARDING_STEPS;

const STEP_NAME = ONBOARDING_STEP_INDEX.name;
const STEP_ORGANIZATION = ONBOARDING_STEP_INDEX.organization;
const STEP_PRIVACY = ONBOARDING_STEP_INDEX.privacy;
const STEP_COMPUTER_USE = ONBOARDING_STEP_INDEX['computer-use'];
const STEP_OVERLAY_PERMISSIONS = ONBOARDING_STEP_INDEX['overlay-permissions'];
const STEP_BROWSER_EXTENSION = ONBOARDING_STEP_INDEX['browser-extension'];
const STEP_WINDOWS_SANDBOX = ONBOARDING_STEP_INDEX['windows-sandbox'];
const STEP_PLUGINS = ONBOARDING_STEP_INDEX.plugins;
const STEP_SIMPLE_MCP = ONBOARDING_STEP_INDEX['simple-mcp'];
const STEP_MODEL_SETUP = ONBOARDING_STEP_INDEX['model-setup'];
const STEP_MODEL_CREDITS = ONBOARDING_STEP_INDEX['model-credits'];
const STEP_STAY_CONNECTED = ONBOARDING_STEP_INDEX['stay-connected'];
const STEP_FEEDBACK = ONBOARDING_STEP_INDEX.feedback;
const STEP_SIMPLE_WHATSAPP = ONBOARDING_STEP_INDEX['simple-whatsapp'];

const ENABLED_STEPS = ENABLED_ONBOARDING_STEP_INDICES;
const SIMPLE_ENABLED_STEPS = [
  STEP_NAME,
  STEP_ORGANIZATION,
  STEP_PRIVACY,
  STEP_COMPUTER_USE,
  STEP_OVERLAY_PERMISSIONS,
  STEP_BROWSER_EXTENSION,
  STEP_MODEL_SETUP,
  STEP_MODEL_CREDITS,
  STEP_SIMPLE_WHATSAPP,
];
const ONBOARDING_PROFILE_LOAD_TIMEOUT_MS = 1500;
const ONBOARDING_PROFILE_LOAD_MAX_ATTEMPTS = 3;

function hasNoChargedTokens(payload: UsageBreakdownSummaryResponse | null): boolean {
  return payload?.data?.totalChargedTokens === 0;
}

function withInterpreterCreditsStep(steps: number[], includeCreditsStep: boolean): number[] {
  if (includeCreditsStep) {
    return steps;
  }
  return steps.filter((step) => step !== STEP_MODEL_CREDITS);
}

function stepIdsForIndices(stepIndices: number[]): string[] {
  const stepIds: string[] = [];
  for (const stepIndex of stepIndices) {
    const stepId = getOnboardingStepId(stepIndex);
    if (stepId !== null) {
      stepIds.push(stepId);
    }
  }
  return stepIds;
}

type LoadProfilesFn = () => Promise<ProfilesResponse>;

interface OnboardingCompletionGateOptions {
  timeoutMs?: number;
  maxAttempts?: number;
}

export type OnboardingCompletionGateResult =
  | { kind: 'allow-completion' }
  | { kind: 'require-model-setup'; reason: 'missing-profile' | 'profiles-unavailable' };

async function loadProfilesWithTimeout(
  loadProfiles: LoadProfilesFn,
  timeoutMs: number,
): Promise<ProfilesResponse> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      loadProfiles(),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error('Timed out while loading onboarding profiles.'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

export async function evaluateOnboardingCompletionGate(
  loadProfiles: LoadProfilesFn,
  options: OnboardingCompletionGateOptions = {},
): Promise<OnboardingCompletionGateResult> {
  const timeoutMs = options.timeoutMs ?? ONBOARDING_PROFILE_LOAD_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? ONBOARDING_PROFILE_LOAD_MAX_ATTEMPTS;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const { profiles } = await loadProfilesWithTimeout(loadProfiles, timeoutMs);
      return profiles.length > 0
        ? { kind: 'allow-completion' }
        : { kind: 'require-model-setup', reason: 'missing-profile' };
    } catch {
      continue;
    }
  }

  return { kind: 'require-model-setup', reason: 'profiles-unavailable' };
}

const SLIDE_DURATION = 0.35;
const SLIDE_EASE: [number, number, number, number] = [0.4, 0, 0.2, 1];

const SCREEN_VARIANTS = {
  enter: (navigationDirection: 'forward' | 'backward') => ({
    x: navigationDirection === 'forward' ? '100%' : '-100%',
  }),
  center: {
    x: 0,
    transition: { x: { type: 'tween' as const, duration: SLIDE_DURATION, ease: SLIDE_EASE } },
  },
  exit: (navigationDirection: 'forward' | 'backward') => ({
    x: navigationDirection === 'forward' ? '-100%' : '100%',
    transition: { x: { type: 'tween' as const, duration: SLIDE_DURATION, ease: SLIDE_EASE } },
  }),
};

interface OnboardingOverlayContentProps {
  onComplete: () => void;
  simpleMode: boolean;
}

type ThemeOption = 'light' | 'dark' | 'system';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function OnboardingOverlayContent({ onComplete, simpleMode }: OnboardingOverlayContentProps) {
  "use no memo";

  const { t } = useTranslation();
  const hostCapabilities = getHostCapabilities();
  const {
    currentStep,
    direction,
    goToStep,
    goForward,
    updateUserChoices,
    completeOnboarding,
    detectionResults,
    isDetectionComplete,
    setActiveSteps,
    userChoices,
  } = useOnboarding();
  const { user, session } = useAuth();
  const { totalCredits } = useInterpreterTokenUsage();
  const [showInterpreterCreditsStep, setShowInterpreterCreditsStep] = useState(false);
  const [simpleMcpSummary, setSimpleMcpSummary] = useState<SimpleMcpSummary | null>(null);
  const [simpleDiscoveryReady, setSimpleDiscoveryReady] = useState(
    !simpleMode || !hostCapabilities.onboardingSteps.mcpDiscovery,
  );
  const runtimePlatform = getRuntimeSystemInfo().platform;
  const windowsSandboxNeeded = useWindowsSandboxNeeded(
    runtimePlatform === 'win32' && hostCapabilities.workspace === 'filesystem',
  );
  const restoredStepFromProgressRef = useRef(false);

  useEffect(() => {
    if (!simpleMode || !hostCapabilities.onboardingSteps.mcpDiscovery) return;
    let active = true;
    void discoverSimpleMcps()
      .then((summary) => { if (active) setSimpleMcpSummary(summary); })
      .catch(() => {})
      .finally(() => { if (active) setSimpleDiscoveryReady(true); });
    return () => { active = false; };
  }, [simpleMode, hostCapabilities.onboardingSteps.mcpDiscovery]);

  useEffect(() => {
    const stepName = getOnboardingStepTelemetryName(currentStep);
    telemetryIpc.track('onboarding_step_viewed', { step: stepName, stepIndex: currentStep }, undefined).catch(() => {});
  }, [currentStep]);

  useEnvironmentDetection();

  const activeStepIndices = useMemo(() => {
    const steps = simpleMode
      ? shouldShowSimpleMcpStep(simpleMcpSummary)
        ? SIMPLE_ENABLED_STEPS.flatMap(step => step === STEP_MODEL_SETUP ? [STEP_SIMPLE_MCP, step] : [step])
        : SIMPLE_ENABLED_STEPS
      : ENABLED_STEPS;
    const local = !isRemoteWorkstationHost() && !isWorkstationReadOnly();
    return hostOnboardingStepIndices(
      withInterpreterCreditsStep(steps, showInterpreterCreditsStep),
      hostCapabilities,
      { platform: runtimePlatform, windowsSandboxNeeded },
    ).filter((index) => local || index !== STEP_ORGANIZATION);
  }, [hostCapabilities, runtimePlatform, showInterpreterCreditsStep, simpleMode, simpleMcpSummary, windowsSandboxNeeded]);

  useEffect(() => {
    setActiveSteps(activeStepIndices);
  }, [activeStepIndices, setActiveSteps]);

  useEffect(() => {
    if (
      restoredStepFromProgressRef.current ||
      (hostCapabilities.onboardingSteps.environmentDetection && !isDetectionComplete) ||
      !simpleDiscoveryReady
    ) {
      return;
    }
    restoredStepFromProgressRef.current = true;
    getOnboardingState()
      .then(({ state }) => {
        const resumedStep = resolveNextIncompleteOnboardingStepIndex(
          activeStepIndices,
          state.completedStepIds,
        );
        if (resumedStep === null || resumedStep === currentStep) {
          return;
        }
        goToStep(resumedStep);
      })
      .catch((error) => {
        console.error('[Onboarding] Failed to restore onboarding progress:', error);
      });
  }, [
    activeStepIndices,
    currentStep,
    goToStep,
    hostCapabilities.onboardingSteps.environmentDetection,
    isDetectionComplete,
    simpleDiscoveryReady,
  ]);

  useEffect(() => {
    if (!isDetectionComplete || !detectionResults) return;
    if (detectionResults.isConfident) {
      updateUserChoices({ bucket: detectionResults.bucket });
    }
  }, [detectionResults, isDetectionComplete, updateUserChoices]);

  useEffect(() => {
    if (!isDetectionComplete || !detectionResults) return;

    const importedToolSummary = buildOnboardingImportedToolSummary({
      detectedProviders: detectionResults.detectedProviders,
      detectedTools: detectionResults.detectedTools,
      detectedConfigDirs: detectionResults.detectedConfigDirs,
      detectedApps: detectionResults.detectedApps,
      generatedAt: new Date().toISOString(),
    });

    getOnboardingState()
      .then(({ state }) => {
        if (
          state.importedToolSummary.summary === importedToolSummary.summary &&
          state.importedToolSummary.sources.join('\n') === importedToolSummary.sources.join('\n')
        ) {
          return;
        }
        return setOnboardingState({
          ...state,
          importedToolSummary,
        });
      })
      .catch((error) => {
        console.error('[Onboarding] Failed to persist imported tool summary:', error);
      });
  }, [detectionResults, isDetectionComplete]);

  useEffect(() => {
    const currentStepPosition = activeStepIndices.indexOf(currentStep);
    if (currentStepPosition <= 0) return;

    const completedStepIds = stepIdsForIndices(activeStepIndices.slice(0, currentStepPosition));
    if (completedStepIds.length === 0) return;

    getOnboardingState()
      .then(({ state }) => {
        const nextCompletedStepIds = Array.from(new Set([
          ...state.completedStepIds,
          ...completedStepIds,
        ]));
        if (nextCompletedStepIds.length === state.completedStepIds.length) {
          return;
        }
        return setOnboardingState({
          ...state,
          completedStepIds: nextCompletedStepIds,
        });
      })
      .catch((error) => {
        console.error('[Onboarding] Failed to persist onboarding progress:', error);
      });
  }, [activeStepIndices, currentStep]);

  const [initialName, setInitialName] = useState<string>('');
  useEffect(() => {
    getUserName()
      .then((data) => {
        if (data.userName) setInitialName(data.userName);
      })
      .catch(() => {});
  }, []);

  const handleOverlayContextMenu = useCallback(async (event: MouseEvent<HTMLDivElement>) => {
    if (!hostCapabilities.nativeContextMenu) return;
    event.preventDefault();

    let activeTheme: ThemeOption = 'system';
    try {
      const response = await themeIpc.get();
      activeTheme = response.theme;
    } catch (error) {
      console.error('[Onboarding] Failed to load theme for context menu:', error);
    }

    const items: ContextMenuItem[] = [
      {
        label: t('onboarding.theme.label'),
        action: 'theme',
        submenu: [
          { label: activeTheme === 'light' ? t('onboarding.theme.lightCurrent') : t('onboarding.theme.light'), action: 'theme-light' },
          { label: activeTheme === 'dark' ? t('onboarding.theme.darkCurrent') : t('onboarding.theme.dark'), action: 'theme-dark' },
          { label: activeTheme === 'system' ? t('onboarding.theme.systemCurrent') : t('onboarding.theme.system'), action: 'theme-system' },
        ],
      },
    ];

    const action = await showContextMenu(items, 'onboarding_theme');
    if (!action || !action.startsWith('theme-')) return;

    const nextTheme = action.replace('theme-', '') as ThemeOption;
    if (!['light', 'dark', 'system'].includes(nextTheme)) return;

    try {
      await themeIpc.set(nextTheme);
    } catch (error) {
      console.error('[Onboarding] Failed to set theme from context menu:', error);
    }
  }, [hostCapabilities.nativeContextMenu, t]);

  const handleNameSubmit = useCallback(
    async (name: string) => {
      await setUserName(name);
      updateUserChoices({ name });
      goForward();
    },
    [updateUserChoices, goForward],
  );

  const handlePrivacySelect = useCallback(
    async (telemetryEnabled: boolean) => {
      await telemetryIpc.set(telemetryEnabled);
      updateUserChoices({ telemetryEnabled });
      telemetryIpc.trackOnboarding('privacy_completed', { telemetryEnabled }).catch(() => {});
      await delay(300);
      goForward();
    },
    [updateUserChoices, goForward],
  );

  const handleEmailSubmit = useCallback(
    (email: string) => {
      updateUserChoices({ email });
      userEmailIpc.set(email).catch(() => {});
    },
    [updateUserChoices],
  );

  const handleNewsletterSubscribe = useCallback(async (email: string): Promise<void> => {
    await newsletterIpc.subscribe(email);
  }, []);

  const handleOnboardingComplete = useCallback(async (): Promise<boolean> => {
    const completionGate = await evaluateOnboardingCompletionGate(getProfiles);
    if (completionGate.kind === 'require-model-setup') {
      goToStep(STEP_MODEL_SETUP);
      return false;
    }

    if (hostCapabilities.workspace === 'filesystem') {
      if (simpleMode) {
        await workspaceIpc.getSimple();
      } else {
        const currentWorkspace = await workspaceIpc.get().catch(() => null);
        if (!currentWorkspace?.workspace) {
          await workspaceIpc.createSample().catch(() => {});
        }
      }
    }

    telemetryIpc.trackOnboarding('onboarding_completed', {}).catch(() => {});
    const { state } = await getOnboardingState();
    await setOnboardingState({
      ...state,
      completed: true,
      completedStepIds: stepIdsForIndices(activeStepIndices),
    });
    completeOnboarding();
    onComplete();
    return true;
  }, [activeStepIndices, completeOnboarding, goToStep, hostCapabilities.workspace, onComplete, simpleMode]);

  const resolveInterpreterCreditsIntroEligibility = useCallback(async (): Promise<boolean> => {
    const billingApiBaseUrl = distributionProductConfig.billingApiBaseUrl.trim().replace(/\/+$/, '');
    if (!billingApiBaseUrl || !user?.id || !session?.access_token) {
      return false;
    }
    if (typeof totalCredits !== 'number' || !Number.isFinite(totalCredits)) {
      return false;
    }
    if (Math.round(totalCredits) !== INTERPRETER_STARTER_CREDITS) {
      return false;
    }

    try {
      const response = await fetch(`${billingApiBaseUrl}/v0/stripe/usage_breakdown_summary`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': session.access_token,
        },
        body: JSON.stringify({ userId: user.id }),
      });

      const payload = await response.json().catch(() => null) as UsageBreakdownSummaryResponse | null;
      if (!response.ok) return false;
      return hasNoChargedTokens(payload);
    } catch {
      return false;
    }
  }, [session, totalCredits, user]);

  const handleModelSetupComplete = useCallback(async (selectedPackIds: string[]) => {
    if (selectedPackIds.includes('hosted')) {
      const canShowInterpreterCreditsIntro = await resolveInterpreterCreditsIntroEligibility();
      if (canShowInterpreterCreditsIntro) {
        setShowInterpreterCreditsStep(true);
        goToStep(STEP_MODEL_CREDITS);
        return;
      }
    }
    setShowInterpreterCreditsStep(false);
    if (activeStepIndices[activeStepIndices.length - 1] === STEP_MODEL_SETUP) {
      await handleOnboardingComplete();
      return;
    }
    goForward();
  }, [activeStepIndices, goForward, goToStep, handleOnboardingComplete, resolveInterpreterCreditsIntroEligibility]);

  const handleInterpreterCreditsContinue = useCallback(() => {
    goForward();
  }, [goForward]);

  const handleGlobalEnterAdvance = useCallback(() => {
    switch (currentStep) {
      case STEP_COMPUTER_USE:
      case STEP_OVERLAY_PERMISSIONS:
      case STEP_BROWSER_EXTENSION:
      case STEP_WINDOWS_SANDBOX:
      case STEP_PLUGINS:
        goForward();
        return;
      case STEP_FEEDBACK:
        void handleOnboardingComplete();
        return;
      default:
        return;
    }
  }, [currentStep, goForward, handleOnboardingComplete]);

  useOnboardingNavigation({
    enabled: [
      STEP_COMPUTER_USE,
      STEP_OVERLAY_PERMISSIONS,
      STEP_BROWSER_EXTENSION,
      STEP_WINDOWS_SANDBOX,
      STEP_PLUGINS,
    ].includes(currentStep),
    canAdvance: true,
    onEnter: handleGlobalEnterAdvance,
    allowEnterFromInteractive: false,
  });

  const renderScreen = (stepToRender: number) => {
    switch (stepToRender) {
      case STEP_NAME:
        return <NameScreen onNext={handleNameSubmit} initialName={initialName} />;
      case STEP_ORGANIZATION:
        return <OrganizationScreen onNext={goForward} />;
      case STEP_PRIVACY:
        return <PrivacyScreen onNext={handlePrivacySelect} />;
      case STEP_COMPUTER_USE:
        return <ComputerUseOnboardingScreen onNext={goForward} />;
      case STEP_OVERLAY_PERMISSIONS:
        return <OverlayPermissionsScreen onNext={goForward} />;
      case STEP_BROWSER_EXTENSION:
        if (simpleMode) return <SimpleBrowserSetupScreen onNext={goForward} discoveryReady={simpleDiscoveryReady} />;
        return <ChromeExtensionScreen onNext={goForward} />;
      case STEP_WINDOWS_SANDBOX:
        return <WindowsSandboxSetupScreen onNext={goForward} />;
      case STEP_PLUGINS:
        return <PluginsOnboardingScreen onNext={goForward} />;
      case STEP_SIMPLE_MCP:
        return simpleMode && shouldShowSimpleMcpStep(simpleMcpSummary) && simpleMcpSummary
          ? <SimpleMcpSetupScreen summary={simpleMcpSummary} onNext={goForward} />
          : null;
      case STEP_MODEL_SETUP:
        return <ModelSetupScreen onComplete={handleModelSetupComplete} />;
      case STEP_MODEL_CREDITS:
        return <InterpreterCreditsLoadedScreen onNext={handleInterpreterCreditsContinue} />;
      case STEP_STAY_CONNECTED:
        return (
          <StayConnectedScreen
            authenticatedEmail={user?.email ?? undefined}
            onEmailSubmit={handleEmailSubmit}
            onNewsletterSubscribe={hasNewsletter() ? handleNewsletterSubscribe : undefined}
            onNext={goForward}
          />
        );
      case STEP_FEEDBACK:
        return <FeedbackScreen onComplete={handleOnboardingComplete} name={userChoices.name} />;
      case STEP_SIMPLE_WHATSAPP:
        return simpleMode ? <SimpleWhatsAppSetupScreen onFinish={handleOnboardingComplete} /> : null;
      default:
        return null;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 92%, transparent)',
      }}
      onContextMenu={handleOverlayContextMenu}
    >
      <div
        className="pointer-events-auto flex h-full w-full items-center justify-center overflow-hidden px-5 pb-5 sm:px-6 sm:pb-6 lg:px-8"
        style={{ paddingTop: 'calc(var(--unit-height) + 10px)' }}
      >
        <div
          className="flex h-full w-full max-w-[920px] min-h-0 flex-col overflow-hidden rounded-[var(--oa-radius-24)]"
          style={{
            height: 'min(640px, calc(100vh - var(--unit-height) - 30px))',
            border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 82%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 94%, transparent)',
            boxShadow: '0 18px 48px -30px var(--shadow-color)',
          }}
        >
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="relative flex-1 min-h-0 overflow-hidden">
              <MotionConfig reducedMotion="never">
                <AnimatePresence initial={false} custom={direction}>
                  <motion.div
                    key={currentStep}
                    custom={direction}
                    variants={SCREEN_VARIANTS}
                    initial="enter"
                    animate="center"
                    exit="exit"
                    className="absolute inset-0 h-full w-full overflow-hidden"
                  >
                    <div className="h-full w-full overflow-x-hidden overflow-y-auto">
                      {renderScreen(currentStep)}
                    </div>
                  </motion.div>
                </AnimatePresence>
              </MotionConfig>
            </div>

            <NavigationFooter />
          </div>
        </div>
      </div>
    </div>
  );
}

interface OnboardingOverlayProps {
  /** Called when onboarding is complete and the overlay should begin its exit */
  onComplete: () => void;
  simpleMode?: boolean;
}

export function OnboardingOverlay({ onComplete, simpleMode = false }: OnboardingOverlayProps) {
  return (
    <OnboardingProvider totalSteps={TOTAL_STEPS}>
      <OnboardingOverlayContent onComplete={onComplete} simpleMode={simpleMode} />
    </OnboardingProvider>
  );
}
