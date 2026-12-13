import { distributionProductConfig } from '../productConfig';

export const WORKSTATION_ERROR_REPORTING_URL = distributionProductConfig.telemetry.errorReportingUrl;
export const APPROVED_DIRECT_ERROR_INGEST_URL = 'https://feedback.openinterpreter.com/v0/errors';
export const DEFAULT_DIRECT_ERROR_UPLOADS_BASE_URL = 'https://feedback.openinterpreter.com/v0/errors/uploads';
export const APPROVED_MINIDUMP_GCS_BUCKET = 'interpreterwork-private-feedback-889137210718';
export const NATIVE_PROCESS_CRASH_MESSAGE = 'Native process crash';
export const RENDERER_ERROR_IPC_CHANNEL = 'error-reporting:renderer-error';
