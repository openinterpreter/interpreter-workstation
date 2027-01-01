; Keep the stock one-click script, including its separately built uninstaller.
; Load after electron-builder has declared its process checks and generated
; any customFiles_* macros for precompressed resources.
!ifndef BUILD_UNINSTALLER
  !ifndef ONE_CLICK
    !error "Review the first-install hooks before changing installer mode"
  !endif
  !ifndef INSTALL_MODE_PER_ALL_USERS
    !error "Review the first-install hooks before changing install scope"
  !endif
  !ifdef RUN_AFTER_FINISH
    !error "Do not launch the app from elevated setup"
  !endif
  !macro customHeader
    !include "${PROJECT_DIR}\scripts\electron-builder\windows-install-status.nsh"
  !macroend
!endif
