import type { CodexApprovalPolicy, CodexSandboxMode } from './configStore';
import type { ReasoningEffort } from '../shared/types/reasoning';
import {
  createOpenAiApiProgrammaticProfile,
  type ProgrammaticTaskRuntimeConfig,
} from './programmaticTaskRuntimeConfig';

const DEFAULT_PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 5177;

export type CliOptions = {
  help: boolean;
  message?: string;
  messageFile?: string;
  system?: string;
  systemFile?: string;
  threadId?: string;
  timeoutMs?: number;
  workspace?: string;
  workerProfile?: string;
  landingFd?: 3;
  landingCloseOnly?: true;
  home?: string;
  port?: number | 'auto';
  host?: string;
  workstationAccess?: 'read-only' | 'read-write';
  workstationAuth?: 'none' | 'password';
  shutdownAfterTask: boolean;
  streamJsonl: boolean;
  quietStartup: boolean;
  devAutoApproveTools: boolean;
  resultFile?: string;
  skills?: string[];
  codexApprovalPolicy?: CodexApprovalPolicy;
  codexSandboxMode?: CodexSandboxMode;
  codexNetworkAccess?: boolean;
  profileId?: string;
  profileName?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  openAIApiKey?: string;
  openAIApiKeyEnv?: string;
  baseURL?: string;
};

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function getWorkstationHostingError(
  options: Pick<CliOptions, 'host' | 'workstationAccess' | 'workstationAuth'>,
): string | null {
  const host = options.host?.trim() || '127.0.0.1';
  if (isLoopbackHost(host)) return null;
  if (!options.workstationAccess) {
    return 'Binding Workstation beyond loopback requires --access read-only or --access read-write.';
  }
  if (options.workstationAuth !== 'password') {
    return 'Externally bound Workstation requires --auth password.';
  }
  return null;
}

export function parseCliOptions(argv: string[]): CliOptions {
  const options: CliOptions = {
    help: false,
    shutdownAfterTask: false,
    streamJsonl: false,
    quietStartup: false,
    devAutoApproveTools: false,
    port: DEFAULT_PORT,
  };

  const nextValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--headless':
      case '--':
        break;
      case '--message':
        options.message = nextValue(index, arg);
        index += 1;
        break;
      case '--message-file':
        options.messageFile = nextValue(index, arg);
        index += 1;
        break;
      case '--system':
        options.system = nextValue(index, arg);
        index += 1;
        break;
      case '--system-file':
        options.systemFile = nextValue(index, arg);
        index += 1;
        break;
      case '--thread-id':
        options.threadId = nextValue(index, arg);
        index += 1;
        break;
      case '--landing-fd':
        if (options.landingFd || nextValue(index, arg) !== '3') throw new Error('Expected one --landing-fd 3');
        options.landingFd = 3;
        index++;
        break;
      case '--landing-close-only':
        if (options.landingCloseOnly) throw new Error('Duplicate --landing-close-only');
        options.landingCloseOnly = true;
        break;
      case '--worker-profile':
        if (options.workerProfile !== undefined) throw new Error('Duplicate --worker-profile');
        options.workerProfile = nextValue(index, arg);
        index += 1;
        break;
      case '--profile-id':
        options.profileId = nextValue(index, arg);
        index += 1;
        break;
      case '--profile-name':
        options.profileName = nextValue(index, arg);
        index += 1;
        break;
      case '--model':
        options.modelId = nextValue(index, arg);
        index += 1;
        break;
      case '--reasoning': {
        const reasoning = nextValue(index, arg);
        if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(reasoning)) {
          throw new Error(`Invalid reasoning effort: ${reasoning}`);
        }
        options.reasoningEffort = reasoning as ReasoningEffort;
        index += 1;
        break;
      }
      case '--openai-api-key':
        options.openAIApiKey = nextValue(index, arg);
        index += 1;
        break;
      case '--openai-api-key-env':
        options.openAIApiKeyEnv = nextValue(index, arg);
        index += 1;
        break;
      case '--base-url':
        options.baseURL = nextValue(index, arg);
        index += 1;
        break;
      case '--timeout-ms':
        options.timeoutMs = Number(nextValue(index, arg));
        index += 1;
        break;
      case '--home':
        options.home = nextValue(index, arg);
        index += 1;
        break;
      case '--workspace':
        options.workspace = nextValue(index, arg);
        index += 1;
        break;
      case '--port': {
        const rawPort = nextValue(index, arg);
        if (rawPort === 'auto') {
          options.port = 'auto';
        } else {
          const parsedPort = Number(rawPort);
          if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
            throw new Error(`Invalid port: ${rawPort}`);
          }
          options.port = parsedPort;
        }
        index += 1;
        break;
      }
      case '--host':
        options.host = nextValue(index, arg);
        index += 1;
        break;
      case '--access': {
        const access = nextValue(index, arg);
        if (access !== 'read-only' && access !== 'read-write') {
          throw new Error(`Invalid Workstation access mode: ${access}`);
        }
        options.workstationAccess = access;
        index += 1;
        break;
      }
      case '--auth': {
        const authentication = nextValue(index, arg);
        if (authentication !== 'none' && authentication !== 'password') {
          throw new Error(`Invalid Workstation authentication mode: ${authentication}`);
        }
        options.workstationAuth = authentication;
        index += 1;
        break;
      }
      case '--shutdown-after-task':
      case '--shutdown-after-first-task':
        options.shutdownAfterTask = true;
        break;
      case '--stream-jsonl':
        options.streamJsonl = true;
        break;
      case '--quiet-startup':
        options.quietStartup = true;
        break;
      case '--dev-auto-approve-tools':
        options.devAutoApproveTools = true;
        break;
      case '--result-file':
        options.resultFile = nextValue(index, arg);
        index += 1;
        break;
      case '--skill':
      case '--skill-name':
      case '--skill-path': {
        const skill = nextValue(index, arg);
        options.skills = [...(options.skills ?? []), skill];
        index += 1;
        break;
      }
      case '--approval-policy': {
        const policy = nextValue(index, arg);
        if (policy !== 'never' && policy !== 'on-failure' && policy !== 'on-request' && policy !== 'untrusted') {
          throw new Error(`Invalid approval policy: ${policy}`);
        }
        options.codexApprovalPolicy = policy;
        index += 1;
        break;
      }
      case '--sandbox': {
        const sandbox = nextValue(index, arg);
        if (sandbox !== 'read-only' && sandbox !== 'workspace-write' && sandbox !== 'danger-full-access') {
          throw new Error(`Invalid sandbox mode: ${sandbox}`);
        }
        options.codexSandboxMode = sandbox;
        index += 1;
        break;
      }
      case '--network-access':
        options.codexNetworkAccess = true;
        break;
      case '--no-network-access':
        options.codexNetworkAccess = false;
        break;
      case '--full-access':
        options.codexSandboxMode = 'danger-full-access';
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error('--timeout-ms must be a positive number');
  }

  if (options.landingCloseOnly && (!options.landingFd || options.system || options.systemFile ||
      options.skills || options.streamJsonl || options.resultFile || options.timeoutMs !== undefined)) {
    throw new Error('--landing-close-only requires --landing-fd 3 and no task options');
  }
  if (options.landingFd && (!options.workerProfile || options.help || options.home ||
      options.message || options.messageFile || options.threadId || options.devAutoApproveTools ||
      options.shutdownAfterTask || shouldOverrideDefaultProfile(options) ||
      options.codexApprovalPolicy || options.codexSandboxMode || options.codexNetworkAccess !== undefined)) {
    throw new Error('Isolated landing requires a persistent worker with a preconfigured home and profile');
  }
  return options;
}

function shouldOverrideDefaultProfile(cliOptions: CliOptions): boolean {
  return (
    cliOptions.profileId !== undefined
    || cliOptions.profileName !== undefined
    || cliOptions.modelId !== undefined
    || cliOptions.reasoningEffort !== undefined
    || cliOptions.openAIApiKey !== undefined
    || cliOptions.openAIApiKeyEnv !== undefined
    || cliOptions.baseURL !== undefined
  );
}

function resolveDefaultProfileForCliTask(cliOptions: CliOptions) {
  if (!shouldOverrideDefaultProfile(cliOptions)) {
    return undefined;
  }

  const envName = cliOptions.openAIApiKeyEnv ?? 'OPENAI_API_KEY';
  const apiKey = cliOptions.openAIApiKey;
  const environmentKey = apiKey ? undefined : envName;

  if (!apiKey && !process.env[envName]) {
    throw new Error(`Missing OpenAI API key. Set ${envName} or pass --openai-api-key.`);
  }

  return createOpenAiApiProgrammaticProfile({
    id: cliOptions.profileId,
    name: cliOptions.profileName,
    modelId: cliOptions.modelId,
    reasoningEffort: cliOptions.reasoningEffort,
    apiKey,
    environmentKey,
    baseURL: cliOptions.baseURL,
  });
}

export function buildProgrammaticTaskRuntimeConfig(
  cliOptions: CliOptions,
): ProgrammaticTaskRuntimeConfig {
  const defaultProfile = resolveDefaultProfileForCliTask(cliOptions);

  return {
    codexApprovalPolicy: cliOptions.codexApprovalPolicy,
    codexSandboxMode: cliOptions.codexSandboxMode,
    codexNetworkAccess: cliOptions.codexNetworkAccess,
    defaultProfile,
  };
}
