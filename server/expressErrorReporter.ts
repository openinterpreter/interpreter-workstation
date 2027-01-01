import { WORKSTATION_ERROR_REPORTING_URL } from '../shared/constants/errorReporting';
import { APP_VERSION } from '../shared/version';
import { parseErrorToExceptionValues, postAutomaticErrorEvent } from '../electron/utils/errorReporter';

export async function reportUnhandledExpressError(err: unknown, environment: string): Promise<void> {
  if (environment === 'development' || !WORKSTATION_ERROR_REPORTING_URL) return;
  try {
    await postAutomaticErrorEvent({
      enabled: true,
      endpointUrl: WORKSTATION_ERROR_REPORTING_URL,
      environment,
      release: `interpreter-workstation@${APP_VERSION}`,
      processKind: 'server',
      getTelemetryEnabled: async () => (await import('./configStore')).getTelemetryEnabled(),
    }, {
      level: 'error',
      exception: { values: parseErrorToExceptionValues(err, 'auto.http.express') },
    });
  } catch {
    // Error telemetry must never interfere with Express responses.
  }
}
