; app-builder-lib 26.18.0 calls customInit after choosing the registry view
; and install directory, before removing a previous version or writing keys.
Var showFirstInstall
Var installStatus
Var desktopLinkWasMissing

!macro customInit
  IfSilent skipFirstInstall
  ; Only a plain interactive launch. This also excludes --updated, --force-run,
  ; /D overrides and other scripted invocations.
  ${StdUtils.GetAllParameters} $installStatus "0"
  StrCmp $installStatus "" 0 skipFirstInstall

  ; A manual upgrade or repair may have no arguments. Check both scopes
  ; that installSection.nsh can uninstall, including partial installations.
  IfFileExists "$INSTDIR\*.*" skipFirstInstall
  ReadRegStr $installStatus HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  StrCmp $installStatus "" 0 skipFirstInstall
  ReadRegStr $installStatus HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  StrCmp $installStatus "" 0 skipFirstInstall
  ReadRegStr $installStatus HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  StrCmp $installStatus "" 0 skipFirstInstall
  ReadRegStr $installStatus HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
  StrCmp $installStatus "" 0 skipFirstInstall
  StrCpy $showFirstInstall 1
  skipFirstInstall:
  ClearErrors
!macroend

!macro showInstallStage text
  ${If} $showFirstInstall == 1
  ${AndIf} $installStatus != 0
    SendMessage $installStatus ${WM_SETTEXT} 0 "STR:${text}"
  ${EndIf}
!macroend

!macro customCheckAppRunning
  ; installSection.nsh just set SpiderBanner's status label (control 1000)
  ; through $0. Save it before the stock CHECK_APP_RUNNING calls reuse $0.
  StrCpy $installStatus $0
  !insertmacro showInstallStage "Checking for a running copy..."
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  ; setLinkVars has run. Don't mistake a leftover link for one setup created.
  ${If} $showFirstInstall == 1
  ${AndIfNot} ${FileExists} "$newDesktopLink"
    StrCpy $desktopLinkWasMissing 1
  ${EndIf}
  !insertmacro showInstallStage "Unpacking may take a few minutes"
!macroend

; These slots run after extraction, before the installer is cached and
; Windows shortcuts are registered. Never replace a generated resource macro.
!ifmacrondef customFiles_x64
  !macro customFiles_x64
    !insertmacro showInstallStage "Saving setup and shortcuts..."
  !macroend
!endif
!ifmacrondef customFiles_arm64
  !macro customFiles_arm64
    !insertmacro showInstallStage "Saving setup and shortcuts..."
  !macroend
!endif

; One-click calls quitSuccess immediately after this hook. Acknowledge the
; result here, after file associations and shortcuts. UAC can change users,
; so leave the single launch to the user's own desktop.
!macro customInstall
  ${If} $showFirstInstall == 1
    HideWindow
    ${IfNot} ${FileExists} "$appExe"
    ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
    ${OrIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
      MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "Setup could not find all required ${PRODUCT_NAME} files. Run the installer again to repair the installation."
      SetErrorLevel 2
      Quit
    ${EndIf}
    ${If} ${FileExists} "$newStartMenuLink"
      ${If} $desktopLinkWasMissing == 1
      ${AndIf} ${FileExists} "$newDesktopLink"
      ${AndIfNot} ${FileExists} "$newDesktopLink\*.*"
        MessageBox MB_OK|MB_ICONINFORMATION|MB_SETFOREGROUND "${PRODUCT_NAME} is installed.$\r$\n$\r$\nSelect OK, then double-click the ${SHORTCUT_NAME} shortcut on your desktop.$\r$\n$\r$\nIf you don't see it, open Start and search for ${SHORTCUT_NAME}."
      ${Else}
        MessageBox MB_OK|MB_ICONINFORMATION|MB_SETFOREGROUND "${PRODUCT_NAME} is installed.$\r$\n$\r$\nTo open it, select OK, then open Start, search for ${SHORTCUT_NAME} and select the app."
      ${EndIf}
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_SETFOREGROUND "${PRODUCT_NAME} is installed, but its Start menu shortcut is missing.$\r$\n$\r$\nSelect OK, then open $INSTDIR in File Explorer and double-click ${APP_EXECUTABLE_FILENAME}."
    ${EndIf}
  ${EndIf}
!macroend
