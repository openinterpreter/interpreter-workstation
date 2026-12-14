export type ErrorSeverityLevel = 'fatal' | 'error' | 'warning' | 'log' | 'info' | 'debug';

export interface ErrorBreadcrumb {
  type?: string;
  level?: ErrorSeverityLevel;
  event_id?: string;
  category?: string;
  message?: string;
  data?: Record<string, unknown>;
  timestamp?: number | string;
}

export interface ErrorStackFrame {
  filename?: string;
  function?: string;
  module?: string;
  platform?: string;
  lineno?: number;
  colno?: number;
  abs_path?: string;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
  in_app?: boolean;
  instruction_addr?: string;
  addr_mode?: string;
  vars?: Record<string, unknown>;
}

export interface ErrorExceptionMechanism {
  type: string;
  handled?: boolean;
  data?: Record<string, unknown>;
  synthetic?: boolean;
}

export interface ErrorExceptionValue {
  type?: string;
  value?: string;
  module?: string;
  thread_id?: number;
  stacktrace?: {
    frames?: ErrorStackFrame[];
  };
  mechanism?: ErrorExceptionMechanism;
}

export interface ErrorDebugImage {
  type?: string;
  debug_id?: string;
  code_id?: string;
  code_file?: string;
  debug_file?: string;
  image_addr?: string;
  image_size?: number;
  arch?: string;
}

export interface ErrorEvent {
  event_id?: string;
  message?: string;
  logentry?: {
    message?: string;
    params?: unknown[];
  };
  timestamp?: number | string;
  level?: ErrorSeverityLevel;
  platform?: string;
  logger?: string;
  server_name?: string;
  release?: string;
  dist?: string;
  environment?: string;
  sdk?: Record<string, unknown>;
  request?: Record<string, unknown>;
  transaction?: string;
  modules?: Record<string, string>;
  fingerprint?: string[];
  exception?: {
    values?: ErrorExceptionValue[];
  };
  breadcrumbs?: ErrorBreadcrumb[];
  contexts?: Record<string, Record<string, unknown> | undefined>;
  tags?: Record<string, string | number | boolean | null | undefined>;
  extra?: Record<string, unknown>;
  user?: Record<string, unknown> | null;
  type?: undefined;
  debug_meta?: {
    images?: ErrorDebugImage[];
  };
  threads?: {
    values?: Array<Record<string, unknown>>;
  };
}

export interface ErrorEventHint {
  event_id?: string;
  captureContext?: unknown;
  mechanism?: Partial<ErrorExceptionMechanism>;
  syntheticException?: Error | null;
  originalException?: unknown;
  attachments?: Array<{
    data: Uint8Array | string;
    filename: string;
    contentType?: string;
    attachmentType?: string;
  }>;
  data?: unknown;
}
