; Give the unpackaged ListCove AUMID its registered display name. The standard
; Tauri Start-menu shortcut and the WinRT notifier use the same identifier.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\AppUserModelId\${BUNDLEID}" "DisplayName" "${PRODUCTNAME}"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue SHCTX "Software\Classes\AppUserModelId\${BUNDLEID}" "DisplayName"
  DeleteRegKey /ifempty SHCTX "Software\Classes\AppUserModelId\${BUNDLEID}"
!macroend
