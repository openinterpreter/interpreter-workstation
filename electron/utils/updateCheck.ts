export interface UpdateCheckResult {
  isUpdateAvailable?: boolean;
  downloadPromise?: Promise<unknown> | null;
}

export interface AutoUpdaterCheckLike {
  checkForUpdates(): Promise<UpdateCheckResult | null | undefined>;
}

export async function checkForUpdatesSafely(
  autoUpdater: AutoUpdaterCheckLike,
  onDownloadError: (error: unknown) => void = () => {},
): Promise<boolean | undefined> {
  const result = await autoUpdater.checkForUpdates();
  result?.downloadPromise?.catch(onDownloadError);
  return result?.isUpdateAvailable;
}
