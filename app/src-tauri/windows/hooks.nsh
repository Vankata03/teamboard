; Agents keep `openboard.exe mcp` running, and Windows won't overwrite or delete a running program,
; but it will rename one. So the old command steps aside before an update or uninstall; its file is
; deleted by the next one that finds it no longer running.
!macro MOVE_COMMAND_ASIDE
  Delete "$INSTDIR\openboard-old-*.exe"
  ${If} ${FileExists} "$INSTDIR\openboard.exe"
    System::Call "kernel32::GetTickCount() i .r0"
    Rename "$INSTDIR\openboard.exe" "$INSTDIR\openboard-old-$0.exe"
    Delete "$INSTDIR\openboard-old-$0.exe"
  ${EndIf}
  ClearErrors
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MOVE_COMMAND_ASIDE
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MOVE_COMMAND_ASIDE
!macroend
