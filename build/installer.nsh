!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadRegStr $0 HKCU "Software\Classes\tenuvault\shell\open\command" ""
    ${if} $0 == '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" $\"%1$\"'
      DeleteRegKey HKCU "Software\Classes\tenuvault"
    ${endIf}
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; Unregister-ScheduledTask -TaskName ('TenuVault Background ' + $$sid) -Confirm:$$false -ErrorAction SilentlyContinue"`
    Pop $0
    Pop $0
    ClearErrors
  ${endIf}
!macroend
