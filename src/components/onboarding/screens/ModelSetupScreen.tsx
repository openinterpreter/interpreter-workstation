/**
 * ModelSetupScreen
 *
 * Unified horizontal provider card list for onboarding:
 * - ChatGPT presented in the same first-class card grammar alongside API & local providers
 * - Auto-detects configured keys, OAuth sessions, and local runtimes and auto-adds them
 * - Reviews model choices and checks provider metadata before saving
 * - Users can un-add detected providers, add API keys inline, or add a custom endpoint
 */

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronUp, HardDrive, Key, Loader2, Plus } from 'lucide-react';

import {
  buildOpenAIOAuthOnboardingPack,
  chooseOpenAIModelRoles,
  getHostedOnboardingFastProfileId,
  getOnboardingModelPack,
  type OnboardingModelPack,
} from '../../../../shared/types/modelDefaults';
import { hasHostedApi } from '../../../../shared/productConfig';
import type { WireApi } from '../../../../shared/types/model';
import type { Profile } from '../../../../shared/types/profile';
import {
  getApiPresetBaseURL,
  isDeepSeekApiBaseURL,
  type ApiFormat,
  type EnvApiKeysResult,
  type LmStudioStatus,
  type OllamaStatus,
  type SupportedOpenAIOAuthModel,
} from '../../../../shared/types/provider';
import {
  createProfile,
  getProfiles,
  setDefaultProfile,
  updateProfile,
} from '../../../api';
import { useAuth } from '../../../contexts/AuthContext';
import { useInterpreterProviders } from '../../../hooks/use-interpreter-models';
import {
  getBrowserProjectModelDownload,
  getHostCapabilities,
  providers as providersIpc,
} from '../../../ipc';
import { inferProfileIdFromEndpoint } from '@/lib/codex/profile-options';
import { cn } from '../../../lib/utils';
import { AUTH_URL_COPIED_MESSAGE, AUTH_URL_OPEN_FAILED_MESSAGE, openAuthUrl } from '../../../utils/authUrl';
import {
  trackOAuthSignInCompleted,
  trackOAuthSignInFailed,
  trackOAuthSignInStarted,
} from '../../../utils/telemetry';
import { AuthSignIn } from '../../auth/AuthSignIn';
import { AnthropicIcon, DeepSeekIcon, GoogleIcon, GroqIcon, OpenAIIcon, OpenRouterIcon } from '../../icons/BrandIcons';
import { InterpreterLogoMark } from '../../InterpreterLogoMark';
import { NativeSelect } from '../../ui/NativeSelect';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { OnboardingModal } from '../components/OnboardingModal';
import { OnboardingHeading, OnboardingScreenShell } from '../components/OnboardingScreenShell';
import { copyTextToClipboard } from '../../../utils/clipboard';
import { bindOAuthCancellation, isOAuthBusy } from '../../../utils/oauthCancellation';
import { useOAuthPollTimers, useRunOnDeps, withSetupTimeout } from '../../../hooks/useOnboardingModelSetup';
import { useOnboardingFooter } from '../../../hooks/useOnboardingFooter';
import { buildLmStudioPack, buildOllamaPack } from './localRuntimeOnboarding';
import { SetupConnectionReview, type SetupGroup, type SetupReview } from './SetupConnectionReview';
import { GEMINI_BASE_URL, SETUP_LOOPBACK, setupDestinations, setupEndpoint, setupErrors } from '../../../../shared/types/setupConnection';

export { buildLmStudioPack, buildOllamaPack } from './localRuntimeOnboarding';

export type OnboardingApiProviderId = 'openai' | 'anthropic' | 'google' | 'openrouter' | 'groq' | 'deepseek';
export type UnifiedProviderId =
  | 'chatgpt'
  | 'hosted'
  | `api:${OnboardingApiProviderId}`
  | 'local:ollama'
  | 'local:lmstudio';

interface ApiProviderMeta {
  id: OnboardingApiProviderId;
  packId: `api:${OnboardingApiProviderId}`;
  label: string;
  oixProviderId: string;
  envVar: string;
  baseURL: string;
  apiFormat: ApiFormat;
  wireApi: WireApi;
  codexProfileId?: string;
  placeholder: string;
  envResultKey: keyof EnvApiKeysResult;
}

const API_PROVIDER_METAS: readonly ApiProviderMeta[] = [
  {
    id: 'openai',
    packId: 'api:openai',
    label: 'OpenAI API',
    oixProviderId: 'openai',
    envVar: 'OPENAI_API_KEY',
    baseURL: getApiPresetBaseURL('openai'),
    apiFormat: 'openai',
    wireApi: 'responses',
    codexProfileId: 'openai-api',
    placeholder: 'sk-...',
    envResultKey: 'openai',
  },
  {
    id: 'anthropic',
    packId: 'api:anthropic',
    label: 'Anthropic',
    oixProviderId: 'anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    baseURL: getApiPresetBaseURL('anthropic'),
    apiFormat: 'anthropic',
    wireApi: 'messages',
    placeholder: 'sk-ant-...',
    envResultKey: 'anthropic',
  },
  {
    id: 'google',
    packId: 'api:google',
    label: 'Google Gemini',
    oixProviderId: 'google',
    envVar: 'GEMINI_API_KEY',
    baseURL: GEMINI_BASE_URL,
    apiFormat: 'openai',
    wireApi: 'chat',
    placeholder: 'AIza...',
    envResultKey: 'gemini',
  },
  {
    id: 'openrouter',
    packId: 'api:openrouter',
    label: 'OpenRouter',
    oixProviderId: 'openrouter',
    envVar: 'OPENROUTER_API_KEY',
    baseURL: getApiPresetBaseURL('openrouter'),
    apiFormat: 'openai',
    wireApi: 'responses',
    codexProfileId: 'openrouter',
    placeholder: 'sk-or-...',
    envResultKey: 'openrouter',
  },
  {
    id: 'groq',
    packId: 'api:groq',
    label: 'Groq',
    oixProviderId: 'groq',
    envVar: 'GROQ_API_KEY',
    baseURL: getApiPresetBaseURL('groq'),
    apiFormat: 'openai',
    wireApi: 'responses',
    codexProfileId: 'groq',
    placeholder: 'gsk_...',
    envResultKey: 'groq',
  },
  {
    id: 'deepseek',
    packId: 'api:deepseek',
    label: 'DeepSeek',
    oixProviderId: 'deepseek',
    envVar: 'DEEPSEEK_API_KEY',
    baseURL: getApiPresetBaseURL('deepseek'),
    apiFormat: 'openai',
    wireApi: 'chat',
    codexProfileId: 'deepseek',
    placeholder: 'sk-...',
    envResultKey: 'deepseek',
  },
];

const hostedDistributionEnabled = hasHostedApi();

function toSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

function toOnboardingProfiles(pack: OnboardingModelPack): Profile[] {
  return pack.profiles.map((profileTemplate) => ({
    id: profileTemplate.id,
    name: profileTemplate.name,
    provider: profileTemplate.provider,
    providerId: profileTemplate.providerId,
    modelId: profileTemplate.modelId,
    baseURL: profileTemplate.baseURL,
    codexProfileId: profileTemplate.codexProfileId,
    helpDescription: profileTemplate.helpDescription,
    isBuiltin: false,
  }));
}

function getDefaultBaseUrlForFormat(format: ApiFormat): string {
  return format === 'anthropic'
    ? getApiPresetBaseURL('anthropic')
    : getApiPresetBaseURL('openai');
}

function renderProviderIcon(id: UnifiedProviderId): ReactNode {
  switch (id) {
    case 'chatgpt':
    case 'api:openai':
      return <OpenAIIcon className="h-5 w-5 text-foreground" />;
    case 'hosted':
      return <InterpreterLogoMark className="h-5 w-5 text-foreground" />;
    case 'api:anthropic':
      return <AnthropicIcon className="h-5 w-5 text-foreground" />;
    case 'api:google':
      return <GoogleIcon className="h-5 w-5 text-foreground" />;
    case 'api:openrouter':
      return <OpenRouterIcon className="h-5 w-5 text-foreground" />;
    case 'api:groq':
      return <GroqIcon className="h-5 w-5 text-foreground" />;
    case 'api:deepseek':
      return <DeepSeekIcon className="h-5 w-5 text-foreground" />;
    case 'local:ollama':
    case 'local:lmstudio':
      return <HardDrive className="h-5 w-5" />;
  }
}

function matchExistingProfileForMeta(profile: Profile, meta: ApiProviderMeta): boolean {
  if (profile.isBuiltin || profile.provider !== 'api') return false;
  const endpoint = setupEndpoint(profile.baseURL);
  return endpoint?.href.replace(/\/+$/, '') === meta.baseURL;
}

function listedForInference(status: LmStudioStatus) {
  if (!status.inferenceModelIds) return status;
  const visible = new Set(status.inferenceModelIds);
  return {
    ...status,
    models: status.models?.filter(id => visible.has(id)),
    lmStudioModels: status.lmStudioModels?.filter(model => visible.has(model.id)),
  };
}

function localStatusText(status: OllamaStatus | LmStudioStatus) {
  if (!status.running || ('inferenceAvailable' in status && status.inferenceAvailable === false)) {
    return 'Start the local server, then refresh providers.';
  }
  const count = status.models?.length ?? 0;
  return count ? `${count} with reported tool support · Choose on Continue` : 'Install a model with tool support, then refresh.';
}

interface UnifiedProviderCardProps {
  testId?: string;
  icon: ReactNode;
  title: string;
  subtitle: string;
  modelSummary?: string;
  badge?: string;
  added: boolean;
  busy?: boolean;
  actionButtonLabel?: string;
  onToggleOrAction: () => void;
  expandedContent?: ReactNode;
}

function UnifiedProviderCard({
  testId,
  icon,
  title,
  subtitle,
  modelSummary,
  badge,
  added,
  busy,
  actionButtonLabel,
  onToggleOrAction,
  expandedContent,
}: UnifiedProviderCardProps) {
  return (
    <div
      data-testid={testId}
      className={cn(
        'rounded-[14px] border px-4 py-3 transition-colors',
        added
          ? 'border-primary/45 bg-primary/[0.04]'
          : 'border-[var(--oa-border)] bg-[color-mix(in_srgb,var(--oa-bg-app)_88%,var(--oa-bg-subtle)_12%)]',
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
            style={{
              border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 58%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 80%, var(--oa-bg-subtle) 20%)',
            }}
          >
            {icon}
          </div>

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ui-sm font-medium text-[var(--oa-text-strong)]">
                {title}
              </span>
              {badge ? (
                <span className="rounded-full border border-[var(--oa-border)] px-2 py-0.5 text-[10px] font-medium text-[var(--oa-text-muted)]">
                  {badge}
                </span>
              ) : null}
            </div>
            <p className="truncate text-ui-xs text-[var(--oa-text-muted)]">
              {subtitle}
            </p>
            {modelSummary ? (
              <p className="mt-0.5 truncate text-[11px] text-[var(--oa-text-faint)]">
                {modelSummary}
              </p>
            ) : null}
          </div>
        </div>

        <Button
          type="button"
          variant={added ? 'secondary' : 'outline'}
          size="sm"
          disabled={busy}
          onClick={onToggleOrAction}
          data-testid={testId ? `${testId}-toggle` : undefined}
          className={cn(
            'shrink-0 rounded-full',
            added && 'bg-emerald-500/12 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400',
          )}
        >
          {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          {added ? (
            <>
              <Check className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              Added
            </>
          ) : (
            actionButtonLabel || 'Add'
          )}
        </Button>
      </div>

      {expandedContent ? (
        <div className="mt-3 border-t border-[var(--oa-border)] pt-3">
          {expandedContent}
        </div>
      ) : null}
    </div>
  );
}

interface ModelSetupScreenProps {
  onComplete: (selectedPackIds: string[]) => void | Promise<void>;
}

export function ModelSetupScreen({ onComplete }: ModelSetupScreenProps) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const capabilities = getHostCapabilities().modelSetup;

  const [loadingInitial, setLoadingInitial] = useState(true);
  const [review, setReview] = useState<SetupReview | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [existingDefaultId, setExistingDefaultId] = useState<string | null>(null);
  const [existingProfiles, setExistingProfiles] = useState<Profile[]>([]);

  const [oauthConnected, setOauthConnected] = useState(false);
  const [oauthEmail, setOauthEmail] = useState<string | undefined>(undefined);
  const [oauthConnecting, setOauthConnecting] = useState(false);
  const [oauthNotice, setOauthNotice] = useState<string | null>(null);
  const [oauthModels, setOauthModels] = useState<SupportedOpenAIOAuthModel[]>([]);

  const [envApiKeys, setEnvApiKeys] = useState<EnvApiKeysResult | null>(null);
  const [ollamaStatus, setOllamaStatus] = useState<OllamaStatus>({ running: false });
  const [lmStudioStatus, setLmStudioStatus] = useState<LmStudioStatus>({ running: false });
  const [latestModelsByProvider, setLatestModelsByProvider] = useState<Record<string, SupportedOpenAIOAuthModel[]>>({});

  const [enabledProviders, setEnabledProviders] = useState<Set<UnifiedProviderId>>(new Set());
  const userToggledRef = useRef<Set<UnifiedProviderId>>(new Set());
  const [inlineApiKeys, setInlineApiKeys] = useState<Partial<Record<OnboardingApiProviderId, string>>>({});
  const [expandedApiProvider, setExpandedApiProvider] = useState<OnboardingApiProviderId | null>(null);
  const [draftApiKey, setDraftApiKey] = useState('');

  const [showHostedAuth, setShowHostedAuth] = useState(false);

  const [customExpanded, setCustomExpanded] = useState(false);
  const [customAddedProfiles, setCustomAddedProfiles] = useState<Profile[]>([]);
  const [customName, setCustomName] = useState('');
  const [customApiFormat, setCustomApiFormat] = useState<ApiFormat>('openai');
  const [customModelId, setCustomModelId] = useState('');
  const [customBaseURL, setCustomBaseURL] = useState(getApiPresetBaseURL('openai'));
  const [customApiKey, setCustomApiKey] = useState('');

  const { data: runtimeProviders } = useInterpreterProviders(true);
  const [browserModels, setBrowserModels] = useState<SupportedOpenAIOAuthModel[]>([]);
  const [browserSelectedModelId, setBrowserSelectedModelId] = useState<string>('');
  const [browserDownloadProgress, setBrowserDownloadProgress] = useState<string | null>(null);

  const {
    pollRef: oauthPollTimerRef, timeoutRef: oauthTimeoutTimerRef,
    clearTimers: clearOAuthTimers, start: startOAuth, cancel: cancelOAuth,
  } = useOAuthPollTimers();

  const fetchProviderModels = useCallback(async (oixProviderId: string): Promise<SupportedOpenAIOAuthModel[]> => {
    try {
      if (typeof providersIpc.listLatestOnboardingModels === 'function') {
        const res = capabilities.runtimeLocalModels
          ? await providersIpc.listLatestOnboardingModels(oixProviderId, 4)
          : await providersIpc.listLatestOnboardingModels(oixProviderId, 50, true);
        if (res?.models && res.models.length > 0) return res.models;
      }
    } catch {
      // Fallback below.
    }
    if (!capabilities.runtimeLocalModels) return [];
    try {
      if (typeof providersIpc.listInterpreterModels === 'function') {
        const res = await providersIpc.listInterpreterModels(oixProviderId);
        return (res?.models ?? []).slice(0, 4);
      }
    } catch {
      // Ignore fallback error.
    }
    return [];
  }, [capabilities.runtimeLocalModels]);

  useRunOnDeps(() => {
    let active = true;

    async function loadSetup() {
      setLoadingInitial(true);
      setSetupError(null);

      try {
        const profilesResp = await withSetupTimeout(getProfiles());
        if (!active) return;
        const currentProfiles = profilesResp?.profiles ?? [];
        setExistingProfiles(currentProfiles);
        setExistingDefaultId(profilesResp.defaultProfileId);

        if (capabilities.runtimeLocalModels) {
          const browserProvider = runtimeProviders?.find((p) => p.id === 'local') || runtimeProviders?.[0];
          if (browserProvider) {
            const models = await fetchProviderModels(browserProvider.id);
            if (!active) return;
            setBrowserModels(models);
            const firstDefault = models.find((m) => m.isDefault) ?? models[0];
            if (firstDefault) setBrowserSelectedModelId(firstDefault.id);
          }
          return;
        }

        const [
          oauthResp,
          envResp,
          ollamaResp,
          lmStudioResp,
          ...catalogEntries
        ] = await withSetupTimeout(Promise.all([
          capabilities.chatgptSignIn !== 'unavailable' && typeof providersIpc.getOAuthStatus === 'function'
            ? providersIpc.getOAuthStatus('openai').catch(() => ({ isConnected: false }))
            : Promise.resolve({ isConnected: false }),
          capabilities.apiKeyProviders && typeof providersIpc.getEnvApiKeys === 'function'
            ? providersIpc.getEnvApiKeys().catch(() => null)
            : Promise.resolve(null),
          capabilities.localRuntimeProbes && typeof providersIpc.getOllamaStatus === 'function'
            ? providersIpc.getOllamaStatus(SETUP_LOOPBACK.ollama).catch(() => ({ running: false }))
            : Promise.resolve({ running: false }),
          capabilities.localRuntimeProbes && typeof providersIpc.getLmStudioStatus === 'function'
            ? providersIpc.getLmStudioStatus(SETUP_LOOPBACK.lmstudio).catch(() => ({ running: false }))
            : Promise.resolve({ running: false }),
          ...API_PROVIDER_METAS.map(async (meta) => [meta.oixProviderId, await fetchProviderModels(meta.oixProviderId)] as const),
        ]));

        if (!active) return;

        const isOAuth = Boolean(oauthResp?.isConnected);
        setOauthModels([]);
        setOauthConnected(isOAuth);
        setOauthEmail((oauthResp as { email?: string })?.email);
        setEnvApiKeys(envResp);
        setOllamaStatus(ollamaResp || { running: false });
        const availableLmStudio = listedForInference(lmStudioResp);
        setLmStudioStatus(availableLmStudio);

        const modelsMap: Record<string, SupportedOpenAIOAuthModel[]> = {};
        for (const [providerId, models] of catalogEntries) {
          modelsMap[providerId] = models;
        }
        setLatestModelsByProvider(modelsMap);

        if (isOAuth && typeof providersIpc.listOpenAIOAuthModels === 'function') {
          providersIpc.listOpenAIOAuthModels()
            .then((res) => { if (active && res?.models) setOauthModels(res.models); })
            .catch(() => {});
        }

        const autoAdded = new Set<UnifiedProviderId>();
        if (isOAuth) {
          autoAdded.add('chatgpt');
        }
        if (
          hostedDistributionEnabled &&
          capabilities.hostedAccount &&
          (user || currentProfiles.some((p) => !p.isBuiltin && (p.id === 'interpreter-smart' || p.id.startsWith('onboarding:hosted-'))))
        ) {
          autoAdded.add('hosted');
        }
        for (const meta of API_PROVIDER_METAS) {
          const envEntry = envResp?.[meta.envResultKey];
          const hasSavedProfile = currentProfiles.some((p) => matchExistingProfileForMeta(p, meta));
          if (envEntry?.found || hasSavedProfile) {
            autoAdded.add(meta.packId);
          }
        }
        if ('models' in ollamaResp && ollamaResp.models?.length) autoAdded.add('local:ollama');
        if (availableLmStudio.models?.length && availableLmStudio.inferenceAvailable !== false) {
          autoAdded.add('local:lmstudio');
        }

        setEnabledProviders((prev) => {
          const merged = new Set([...prev].filter(id => userToggledRef.current.has(id)));
          for (const id of autoAdded) {
            if (!userToggledRef.current.has(id)) {
              merged.add(id);
            }
          }
          return merged;
        });
      } catch {
        if (active) setSetupError('Could not load model settings. Refresh and try again.');
      } finally {
        if (active) setLoadingInitial(false);
      }
    }

    void loadSetup();
    return () => {
      active = false;
    };
  }, [
    capabilities.apiKeyProviders,
    capabilities.chatgptSignIn,
    capabilities.hostedAccount,
    capabilities.localRuntimeProbes,
    capabilities.runtimeLocalModels,
    fetchProviderModels,
    capabilities.runtimeLocalModels ? runtimeProviders : null,
    refresh,
    user,
  ]);

  const toggleProvider = useCallback((id: UnifiedProviderId, nextState?: boolean) => {
    userToggledRef.current.add(id);
    setEnabledProviders((prev) => {
      const next = new Set(prev);
      const target = nextState ?? !next.has(id);
      if (target) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);

  const handleStartChatGptOAuth = useCallback(async () => {
    if (oauthConnected) {
      toggleProvider('chatgpt');
      return;
    }

    setSetupError(null);
    setOauthNotice(null);
    setOauthConnecting(true);
    const signal = startOAuth();
    let flowId: string | undefined;
    oauthTimeoutTimerRef.current = setTimeout(() => {
      cancelOAuth();
      setOauthConnecting(false);
      setOauthNotice(null);
      trackOAuthSignInFailed({
        provider: 'openai', surface: 'onboarding', flowId, error: 'OAuth timed out', stage: 'timeout',
      });
      setSetupError(t('onboarding.modelSetup.connectionTimedOut', 'Timed out while waiting for ChatGPT sign-in.'));
    }, 5 * 60 * 1000);

    try {
      const login = await providersIpc.initiateOAuth('openai');
      if (!login.flowId) throw new Error('Missing login flow');
      flowId = login.flowId;
      const releaseLogin = bindOAuthCancellation(signal, login.flowId);
      if (signal.aborted) return;
      trackOAuthSignInStarted({ provider: 'openai', surface: 'onboarding', flowId });

      const openResult = await openAuthUrl(login.authUrl, {
        copyTextToClipboard: async (url, options) => !signal.aborted && copyTextToClipboard(url, options),
      });
      if (signal.aborted) return;
      if (openResult.status === 'copied') {
        setOauthNotice(AUTH_URL_COPIED_MESSAGE);
      } else if (openResult.status === 'failed') {
        cancelOAuth();
        setOauthConnecting(false);
        setSetupError(AUTH_URL_OPEN_FAILED_MESSAGE);
        return;
      }

      let polling = false;
      oauthPollTimerRef.current = setInterval(async () => {
        if (polling || signal.aborted) return;
        polling = true;
        try {
          const status = await providersIpc.getOAuthStatus('openai', login.flowId);
          if (signal.aborted) return;
          if (status.error || status.flowId !== login.flowId) {
            cancelOAuth();
            setOauthConnecting(false);
            setOauthNotice(null);
            setSetupError(setupErrors.oauth);
            return;
          }
          if (status.isConnected) {
            releaseLogin();
            clearOAuthTimers();
            setOauthConnected(true);
            setOauthEmail(status.email);
            setOauthConnecting(false);
            setOauthNotice(null);
            toggleProvider('chatgpt', true);
            trackOAuthSignInCompleted({
              provider: 'openai',
              surface: 'onboarding',
              flowId: login.flowId,
              hasEmail: Boolean(status.email),
            });
            if (typeof providersIpc.listOpenAIOAuthModels === 'function') {
              const res = await providersIpc.listOpenAIOAuthModels().catch(() => ({ models: [] }));
              if (!signal.aborted) setOauthModels(res.models || []);
            }
          }
        } catch {
          // Keep polling.
        } finally {
          polling = false;
        }
      }, 2000);
    } catch (error) {
      if (signal.aborted) return;
      cancelOAuth();
      setOauthConnecting(false);
      setSetupError(isOAuthBusy(error)
        ? t('onboarding.modelSetup.signInBusy')
        : t('onboarding.modelSetup.failedConnection', 'Failed to start ChatGPT sign-in.'));
    }
  }, [cancelOAuth, clearOAuthTimers, oauthConnected, startOAuth, t, toggleProvider]);

  const handleSaveInlineApiKey = useCallback((meta: ApiProviderMeta) => {
    const trimmed = draftApiKey.trim();
    if (!trimmed) {
      setSetupError(t('onboarding.modelSetup.apiKeyRequired', 'API key is required.'));
      return;
    }
    setSetupError(null);
    setInlineApiKeys((prev) => ({ ...prev, [meta.id]: trimmed }));
    setExpandedApiProvider(null);
    setDraftApiKey('');
    toggleProvider(meta.packId, true);
  }, [draftApiKey, t, toggleProvider]);

  const handleAddCustomModel = useCallback(() => {
    const normalizedModelId = customModelId.trim();
    const normalizedApiKey = customApiKey.trim();
    const normalizedName = customName.trim() || normalizedModelId || 'Custom Model';
    const normalizedBaseURL = customBaseURL.trim();
    setSetupError(null);

    if (!normalizedModelId) {
      setSetupError(t('onboarding.modelSetup.modelIdRequired', 'Model ID is required.'));
      return;
    }
    if (!normalizedApiKey) {
      setSetupError(t('onboarding.modelSetup.apiKeyRequired', 'API key is required.'));
      return;
    }

    if (!setupDestinations({ baseURL: normalizedBaseURL, apiKey: normalizedApiKey, modelId: normalizedModelId }).length) {
      setSetupError(setupErrors.endpoint);
      return;
    }
    const isDeepSeekEndpoint = isDeepSeekApiBaseURL(normalizedBaseURL);

    const customProfile: Profile = {
      id: `onboarding:custom-${toSlug(normalizedModelId) || 'model'}-${Date.now()}`,
      name: normalizedName,
      provider: 'api',
      providerId: undefined,
      modelId: normalizedModelId,
      apiKey: normalizedApiKey,
      apiFormat: customApiFormat,
      baseURL: normalizedBaseURL,
      codexProfileId: inferProfileIdFromEndpoint(normalizedBaseURL),
      wireApi: customApiFormat === 'anthropic' ? 'messages' : isDeepSeekEndpoint ? 'chat' : 'responses',
      useResponsesApi: customApiFormat !== 'anthropic' && !isDeepSeekEndpoint,
      isBuiltin: false,
    };

    setCustomAddedProfiles((prev) => [...prev, customProfile]);
    setCustomExpanded(false);
    setCustomModelId('');
    setCustomName('');
    setCustomApiKey('');
  }, [customApiFormat, customApiKey, customBaseURL, customModelId, customName, t]);

  const hasAnyAddedProvider = capabilities.runtimeLocalModels
    ? Boolean(browserSelectedModelId)
    : enabledProviders.size > 0 ||
      customAddedProfiles.length > 0;

  const handleContinue = useCallback(async () => {
    if (saving || loadingInitial || oauthConnecting || customExpanded || expandedApiProvider) return;
    setSetupError(null);
    setSaving(true);

    try {
      if (capabilities.runtimeLocalModels) {
        const selectedModel = browserModels.find((m) => m.id === browserSelectedModelId) ?? browserModels[0];
        if (!selectedModel) {
          setSetupError('Please select a model to continue.');
          return;
        }
        const download = getBrowserProjectModelDownload();
        if (download) {
          setBrowserDownloadProgress('Downloading local model...');
          await download('local', selectedModel.id, (progress) => {
            const total = progress.total ?? 0;
            const completed = progress.completed ?? 0;
            const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
            setBrowserDownloadProgress(total > 0 ? `Downloading ${pct}%` : 'Downloading...');
          });
        }
        const profile: Profile = {
          id: `onboarding:browser-local-${toSlug(selectedModel.id)}`,
          name: selectedModel.name || selectedModel.id,
          provider: 'local',
          modelId: selectedModel.id,
          isBuiltin: false,
        };
        const { profiles: current } = await getProfiles().catch(() => ({ profiles: [] as Profile[] }));
        if (current.some((p) => p.id === profile.id)) {
          await updateProfile(profile.id, profile);
        } else {
          await createProfile(profile);
        }
        await setDefaultProfile(profile.id);
        await onComplete(['browser:local']);
        return;
      }

      if (!hasAnyAddedProvider) {
        setSetupError(t('onboarding.modelSetup.pickProviderToContinue', 'Add or keep at least one model provider to continue.'));
        return;
      }

      const groups: SetupGroup[] = [];
      const desiredProfiles: Profile[] = [];
      let preferredDefaultId: string | undefined;
      let preferredFastId: string | undefined;

      if (enabledProviders.has('chatgpt') && !oauthConnected) {
        setSetupError(setupErrors.oauth);
        return;
      }
      if (enabledProviders.has('chatgpt') && oauthConnected) {
        const models = oauthModels.length ? oauthModels : await withSetupTimeout(providersIpc.listOpenAIOAuthModels())
          .then(result => result.models, () => []);
        if (!models.length) {
          setSetupError(setupErrors.oauth);
          return;
        }
        const pack = buildOpenAIOAuthOnboardingPack(models);
        const built = toOnboardingProfiles(pack);
        groups.push({ label: 'ChatGPT', profiles: built, preferredId: pack.defaultProfileId });
        desiredProfiles.push(...built);
        preferredDefaultId ||= pack.defaultProfileId;
        const roles = chooseOpenAIModelRoles(models);
        if (roles.fastModelId) {
          const fastSlug = `onboarding:openai-${toSlug(roles.fastModelId)}`;
          preferredFastId ||= built.find((p) => p.id === fastSlug)?.id;
        }
      }

      if (enabledProviders.has('hosted') && hostedDistributionEnabled && capabilities.hostedAccount) {
        const pack = getOnboardingModelPack('hosted');
        desiredProfiles.push(...toOnboardingProfiles(pack));
        preferredDefaultId ||= pack.defaultProfileId;
        preferredFastId ||= getHostedOnboardingFastProfileId(pack);
      }

      for (const meta of API_PROVIDER_METAS) {
        if (!enabledProviders.has(meta.packId)) continue;
        const manualKey = inlineApiKeys[meta.id]?.trim();
        const envDetected = envApiKeys?.[meta.envResultKey];
        const envVarName = envDetected?.environmentKey ?? meta.envVar;
        const saved = existingProfiles.filter((p) => matchExistingProfileForMeta(p, meta));

        if (!manualKey && saved.length) {
          groups.push({ label: meta.label, profiles: saved });
          continue;
        }

        let models = latestModelsByProvider[meta.oixProviderId] ?? [];
        if (models.length === 0) {
          models = await withSetupTimeout(fetchProviderModels(meta.oixProviderId));
        }
        const roles = chooseOpenAIModelRoles(models);
        const defaultModel = models.find((m) => m.id === roles.defaultModelId) ?? models[0];
        if (!defaultModel) {
          setSetupError(`${meta.label} — no models found. Refresh or add a custom model.`);
          return;
        }
        const profiles: Profile[] = [];

        for (const model of models) {
          const id = `onboarding:api-${meta.id}-${toSlug(model.id) || 'default'}`;
          profiles.push({
            id,
            name: model.name || model.id,
            provider: 'api',
            providerId: undefined,
            modelId: model.id,
            baseURL: meta.baseURL,
            apiFormat: meta.apiFormat,
            wireApi: meta.wireApi,
            codexProfileId: meta.codexProfileId,
            useResponsesApi: meta.wireApi === 'responses',
            ...(manualKey ? { apiKey: manualKey } : { environmentKey: envVarName }),
            isBuiltin: false,
          });
        }
        groups.push({ label: meta.label, profiles, preferredId: profiles.find(p => p.modelId === defaultModel.id)?.id });
      }

      for (const runtime of ['ollama', 'lmstudio'] as const) {
        if (!enabledProviders.has(`local:${runtime}`)) continue;
        const label = runtime === 'ollama' ? 'Ollama' : 'LM Studio';
        const status = runtime === 'ollama' ? ollamaStatus : lmStudioStatus;
        const options = { includeRecommendedFallback: false };
        const pack = runtime === 'ollama'
          ? buildOllamaPack(ollamaStatus.ollamaModels, options)
          : buildLmStudioPack(lmStudioStatus.lmStudioModels, [], options);
        if (!status.running || (runtime === 'lmstudio' && lmStudioStatus.inferenceAvailable === false)) {
          setSetupError(`${label} — start the local server and refresh.`);
          return;
        }
        if (!pack.profiles.length) {
          setSetupError(`${label} — install a model with tool support and refresh.`);
          return;
        }
        groups.push({ label, profiles: pack.profiles });
      }
      for (const profile of customAddedProfiles) groups.push({ label: 'Custom', profiles: [profile] });

      if (groups.length) {
        const defaultGroup = groups.findIndex(group => group.profiles.some(p => p.id === existingDefaultId));
        if (defaultGroup >= 0 && existingDefaultId) {
          const [group] = groups.splice(defaultGroup, 1);
          groups.unshift({ ...group, preferredId: existingDefaultId });
        }
        const selection = await new Promise<Profile[] | null>(finish => setReview({ groups, finish }));
        setReview(null);
        if (!selection) return;
        preferredDefaultId = selection[0].id;
        for (const profile of selection) {
          if (!desiredProfiles.includes(profile)) desiredProfiles.push(profile);
        }
      }
      if (!preferredDefaultId) {
        setSetupError('Select a model to continue.');
        return;
      }

      const saved = await withSetupTimeout(providersIpc.saveSetupSelection({
        profiles: desiredProfiles,
        defaultProfileId: preferredDefaultId,
        fastProfileId: preferredFastId,
        previousDefaultId: existingDefaultId ?? null,
        existingIds: existingProfiles.map(profile => profile.id),
      })).catch(() => undefined);
      // A lost acknowledgement cannot tell us whether the batch committed.
      if (!saved) {
        setSetupError('Could not confirm the save. Refresh providers to check your settings before retrying.');
        return;
      }
      if (saved !== 'saved') {
        setSetupError(saved === 'changed'
          ? 'Saved settings differ from this selection. Refresh providers and review the model in Settings.'
          : 'Could not save model settings. Check file permissions and retry.');
        return;
      }

      await onComplete(Array.from(enabledProviders));
    } catch {
      setSetupError('Could not save model settings. Check the connection and retry.');
    } finally {
      setSaving(false);
      setBrowserDownloadProgress(null);
    }
  }, [
    saving,
    loadingInitial,
    customExpanded,
    expandedApiProvider,
    browserModels,
    browserSelectedModelId,
    capabilities.hostedAccount,
    capabilities.runtimeLocalModels,
    customAddedProfiles,
    enabledProviders,
    envApiKeys,
    existingProfiles,
    existingDefaultId,
    fetchProviderModels,
    hasAnyAddedProvider,
    inlineApiKeys,
    latestModelsByProvider,
    lmStudioStatus,
    oauthConnected,
    oauthConnecting,
    oauthModels,
    ollamaStatus,
    onComplete,
    t,
  ]);

  useOnboardingFooter({
    continueLabel: t('onboarding.nav.continue', 'Continue'),
    continueLoading: saving,
    continueDisabled: saving || loadingInitial || oauthConnecting || customExpanded || !!expandedApiProvider,
    onContinue: handleContinue,
  });

  const formatModelSummary = useCallback((models: SupportedOpenAIOAuthModel[] | undefined) => {
    if (!models || models.length === 0) return '';
    return models.map((m) => m.name || m.id).slice(0, 3).join(' · ');
  }, []);

  if (capabilities.runtimeLocalModels) {
    return (
      <OnboardingScreenShell size="medium" align="top">
        <div className="mx-auto w-full max-w-[560px] space-y-5">
          <OnboardingHeading
            title={t('onboarding.modelSetup.chooseProvider', 'Choose your models')}
            description={t('onboarding.modelSetup.runtimeLocalStatus', 'Select a local browser model to get started.')}
            align="center"
          />

          <div className="space-y-2.5">
            {browserModels.map((model) => (
              <UnifiedProviderCard
                key={model.id}
                testId={`browser-model-card-${model.id}`}
                icon={<InterpreterLogoMark className="h-5 w-5 text-foreground" />}
                title={model.name || model.id}
                subtitle={(browserSelectedModelId === model.id && browserDownloadProgress) || 'Runs locally in this browser.'}
                badge={t('onboarding.modelSetup.runtimeLocalBadge', 'Browser')}
                added={browserSelectedModelId === model.id}
                onToggleOrAction={() => setBrowserSelectedModelId(model.id)}
              />
            ))}
          </div>

          {setupError ? <p className="text-center text-ui-xs text-destructive">{setupError}</p> : null}
        </div>
      </OnboardingScreenShell>
    );
  }

  return (
    <OnboardingScreenShell size="medium" align="top">
      <div className="mx-auto w-full max-w-[600px] space-y-4">
        <OnboardingHeading
          title={t('onboarding.modelSetup.unifiedTitle', 'Models')}
          description={t(
            'onboarding.modelSetup.unifiedDescription',
            'Detected providers are preselected. Turn off any you don’t want, then continue to choose and test your models.',
          )}
          align="center"
        />

        {review && <SetupConnectionReview {...review} />}
        <div className="space-y-2.5" inert={saving}>
          {capabilities.chatgptSignIn !== 'unavailable' ? (
            <UnifiedProviderCard
              testId="provider-card-chatgpt"
              icon={renderProviderIcon('chatgpt')}
              title={t('onboarding.modelSetup.chatgptTitle', 'ChatGPT')}
              badge={oauthConnected ? t('onboarding.modelSetup.detected', 'Detected') : undefined}
              subtitle={
                oauthConnected
                  ? oauthEmail
                    ? t('onboarding.modelSetup.connectedAs', { email: oauthEmail })
                    : t('onboarding.modelSetup.chatgptConnected', 'Signed in with ChatGPT')
                  : oauthNotice || t('onboarding.modelSetup.chatgptDescription', 'Use your ChatGPT subscription (Plus / Pro / Team).')
              }
              modelSummary={formatModelSummary(oauthModels.length > 0 ? oauthModels : latestModelsByProvider.openai)}
              added={enabledProviders.has('chatgpt')}
              busy={oauthConnecting || loadingInitial || saving}
              expandedContent={oauthConnecting && (
                <Button type="button" variant="outline" size="sm" onClick={() => {
                  cancelOAuth();
                  setOauthConnecting(false);
                  setOauthNotice(null);
                }}>Cancel sign-in</Button>
              )}
              actionButtonLabel={
                oauthConnecting
                  ? t('onboarding.modelSetup.connecting', 'Connecting...')
                  : t('onboarding.modelSetup.signInWithChatGPT', 'Sign in with ChatGPT')
              }
              onToggleOrAction={() => void handleStartChatGptOAuth()}
            />
          ) : null}

          {hostedDistributionEnabled && capabilities.hostedAccount ? (
            <UnifiedProviderCard
              testId="provider-card-hosted"
              icon={renderProviderIcon('hosted')}
              title={t('onboarding.modelSetup.interpreterTitle', 'Interpreter')}
              subtitle={
                user?.email
                  ? t('onboarding.modelSetup.signedInAs', { email: user.email })
                  : t('onboarding.modelSetup.interpreterDescription', 'Use multiple hosted models with zero API keys.')
              }
              added={enabledProviders.has('hosted')}
              actionButtonLabel={user ? 'Add' : 'Sign in'}
              onToggleOrAction={() => {
                if (user) {
                  toggleProvider('hosted');
                } else {
                  setShowHostedAuth((prev) => !prev);
                }
              }}
              expandedContent={
                showHostedAuth && !user ? (
                  <AuthSignIn onAuthSuccess={() => {
                    setShowHostedAuth(false);
                    toggleProvider('hosted', true);
                  }} />
                ) : undefined
              }
            />
          ) : null}

          {capabilities.apiKeyProviders
            ? API_PROVIDER_METAS.map((meta) => {
                const envFound = Boolean(envApiKeys?.[meta.envResultKey]?.found);
                const manualKey = inlineApiKeys[meta.id];
                const savedMatch = existingProfiles.some((p) => matchExistingProfileForMeta(p, meta));
                const isConfigured = envFound || Boolean(manualKey) || savedMatch;
                const isAdded = enabledProviders.has(meta.packId);
                const isExpanded = expandedApiProvider === meta.id;

                return (
                  <UnifiedProviderCard
                    key={meta.id}
                    testId={`provider-card-${meta.id}`}
                    icon={renderProviderIcon(meta.packId)}
                    title={meta.label}
                    badge={envFound ? t('onboarding.modelSetup.detected', 'Detected') : undefined}
                    subtitle={
                      manualKey ? 'API key entered'
                        : savedMatch ? 'Configured in saved profiles'
                          : envFound ? `${envApiKeys?.[meta.envResultKey]?.environmentKey ?? meta.envVar} detected`
                            : `Enter ${meta.envVar}`
                    }
                    modelSummary={formatModelSummary(latestModelsByProvider[meta.oixProviderId])}
                    added={isAdded}
                    actionButtonLabel={isConfigured ? 'Add' : isExpanded ? 'Cancel' : 'Add'}
                    onToggleOrAction={() => {
                      if (isExpanded) {
                        setExpandedApiProvider(null);
                        setDraftApiKey('');
                        return;
                      }
                      if (isConfigured) {
                        toggleProvider(meta.packId);
                        return;
                      }
                      setExpandedApiProvider((curr) => (curr === meta.id ? null : meta.id));
                      setDraftApiKey(manualKey || '');
                    }}
                    expandedContent={
                      isExpanded ? (
                        <div className="flex items-center gap-2">
                          <div className="relative flex-1">
                            <Key className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--oa-text-muted)]" />
                            <Input
                              type="password"
                              value={draftApiKey}
                              onChange={(e) => setDraftApiKey(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleSaveInlineApiKey(meta);
                                }
                              }}
                              placeholder={meta.placeholder}
                              className="h-8 pl-8 text-ui-xs"
                              autoFocus
                            />
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            onClick={() => handleSaveInlineApiKey(meta)}
                          >
                            Save
                          </Button>
                        </div>
                      ) : isConfigured ? (
                        <Button type="button" variant="outline" size="sm" onClick={() => {
                          setExpandedApiProvider(meta.id);
                          setDraftApiKey('');
                        }}>Change key</Button>
                      ) : undefined
                    }
                  />
                );
              })
            : null}

          {capabilities.localRuntimeProbes ? (
            <>
              <UnifiedProviderCard
                testId="provider-card-ollama"
                icon={renderProviderIcon('local:ollama')}
                title={t('onboarding.modelSetup.ollamaTitle', 'Ollama')}
                badge={ollamaStatus.running ? t('onboarding.modelSetup.detected', 'Detected') : 'Local'}
                subtitle={localStatusText(ollamaStatus)}
                modelSummary={ollamaStatus.ollamaModels?.map(model => model.id).join(' · ')}
                added={enabledProviders.has('local:ollama')}
                onToggleOrAction={() => toggleProvider('local:ollama')}
              />

              <UnifiedProviderCard
                testId="provider-card-lmstudio"
                icon={renderProviderIcon('local:lmstudio')}
                title={t('onboarding.modelSetup.lmStudioTitle', 'LM Studio')}
                badge={lmStudioStatus.running ? t('onboarding.modelSetup.detected', 'Detected') : 'Local'}
                subtitle={localStatusText(lmStudioStatus)}
                modelSummary={lmStudioStatus.lmStudioModels?.map(model => model.id).join(' · ')}
                added={enabledProviders.has('local:lmstudio')}
                onToggleOrAction={() => toggleProvider('local:lmstudio')}
              />
            </>
          ) : null}

          <Button type="button" variant="outline" size="sm" disabled={loadingInitial || saving || oauthConnecting}
            onClick={() => { cancelOAuth(); setRefresh(value => value + 1); }}>
            {loadingInitial ? 'Checking providers…' : 'Refresh providers'}
          </Button>

          {capabilities.customEndpoint ? (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setCustomExpanded((prev) => !prev)}
                className="flex w-full items-center justify-between rounded-[14px] border border-dashed border-[var(--oa-border)] px-4 py-2.5 text-ui-xs font-medium text-[var(--oa-text-muted)] transition-colors hover:bg-foreground/[0.03] hover:text-[var(--oa-text-strong)]"
              >
                <span className="flex items-center gap-2">
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('onboarding.modelSetup.addCustomModel', 'Custom model')}
                  {customAddedProfiles.length > 0 ? ` (${customAddedProfiles.length} added)` : ''}
                </span>
                {customExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>

              {customAddedProfiles.map(profile => (
                <Button key={profile.id} type="button" variant="outline" size="sm"
                  onClick={() => setCustomAddedProfiles(prev => prev.filter(p => p !== profile))}>
                  Remove {profile.modelId}
                </Button>
              ))}
              {customExpanded ? (
                <OnboardingModal
                  open={customExpanded}
                  onClose={() => setCustomExpanded(false)}
                  panelClassName="max-w-[440px] p-5"
                >
                  <div className="space-y-3">
                    <h3 className="text-ui-base font-semibold text-[var(--oa-text-strong)]">
                      {t('onboarding.modelSetup.customModelTitle', 'Custom model')}
                    </h3>
                    <div>
                      <label className="text-ui-xs text-[var(--oa-text-muted)]">{t('onboarding.modelSetup.nameLabel', 'Name')}</label>
                      <Input
                        value={customName}
                        onChange={(e) => setCustomName(e.target.value)}
                        placeholder={t('onboarding.modelSetup.namePlaceholder', 'Custom Model')}
                      />
                    </div>
                    <div>
                      <label className="text-ui-xs text-[var(--oa-text-muted)]">{t('onboarding.modelSetup.apiFormatLabel', 'API format')}</label>
                      <NativeSelect
                        value={customApiFormat}
                        onValueChange={(value) => {
                          const fmt = value as ApiFormat;
                          setCustomApiFormat(fmt);
                          setCustomBaseURL(getDefaultBaseUrlForFormat(fmt));
                          setCustomApiKey('');
                        }}
                        items={[
                          { value: 'openai', label: t('onboarding.modelSetup.openaiCompatible', 'OpenAI Responses API') },
                          { value: 'anthropic', label: t('onboarding.modelSetup.anthropicCompatible', 'Anthropic compatible') },
                        ]}
                      />
                    </div>
                    <div>
                      <label className="text-ui-xs text-[var(--oa-text-muted)]">{t('onboarding.modelSetup.modelIdLabel', 'Model ID')}</label>
                      <Input
                        value={customModelId}
                        onChange={(e) => setCustomModelId(e.target.value)}
                        placeholder="gpt-6.2-sol"
                      />
                    </div>
                    <div>
                      <label className="text-ui-xs text-[var(--oa-text-muted)]">{t('onboarding.modelSetup.baseUrlLabel', 'Base URL')}</label>
                      <Input
                        value={customBaseURL}
                        onChange={(e) => { setCustomBaseURL(e.target.value); setCustomApiKey(''); }}
                      />
                    </div>
                    <div>
                      <label className="text-ui-xs text-[var(--oa-text-muted)]">{t('onboarding.modelSetup.apiKeyLabel', 'API key')}</label>
                      <Input
                        type="password"
                        value={customApiKey}
                        onChange={(e) => setCustomApiKey(e.target.value)}
                        placeholder="sk-..."
                      />
                    </div>
                    {setupError && <p role="alert" className="text-ui-xs text-destructive">{setupError}</p>}
                    <div className="flex justify-end gap-2 pt-2">
                      <Button type="button" variant="outline" size="sm" onClick={() => setCustomExpanded(false)}>
                        Cancel
                      </Button>
                      <Button type="button" size="sm" onClick={() => void handleAddCustomModel()}>
                        Add model
                      </Button>
                    </div>
                  </div>
                </OnboardingModal>
              ) : null}
            </div>
          ) : null}
        </div>

        {setupError && !customExpanded ? (
          <p role="alert" className="text-center text-ui-xs text-destructive">{setupError}</p>
        ) : null}
      </div>
    </OnboardingScreenShell>
  );
}
