!macro customUnInstall
  # AppX registration and the Electron protocol handler belong to the current user.
  # An in-place update invokes the old uninstaller; keep the user's opt-in.
  ${ifNot} ${isUpdated}
  ${andIf} $installMode == "CurrentUser"
    Push $R0
    ReadRegStr $R0 HKCU "Software\Classes\yutong-wechat-share\shell\open\command" ""
    ${if} $R0 == '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" $\"%1$\"'
      nsExec::Exec /TIMEOUT=15000 `"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$$ErrorActionPreference = 'Stop'; Get-AppxPackage -Name 'Yutong.ShareTarget.Dev' -Publisher 'CN=Yutong Share Target Local Integration' | ForEach-Object { Remove-AppxPackage -Package $$_.PackageFullName }"`
      Pop $R0
      ${if} $R0 != "0"
        DetailPrint "The optional Windows WeChat share component could not be removed."
      ${endIf}
      ReadRegStr $R0 HKCU "Software\Classes\yutong-wechat-share\shell\open\command" ""
      ${if} $R0 == '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" $\"%1$\"'
        DeleteRegKey HKCU "Software\Classes\yutong-wechat-share\shell\open\command"
        DeleteRegKey /ifempty HKCU "Software\Classes\yutong-wechat-share\shell\open"
        DeleteRegKey /ifempty HKCU "Software\Classes\yutong-wechat-share\shell"
        DeleteRegValue HKCU "Software\Classes\yutong-wechat-share" "URL Protocol"
        DeleteRegValue HKCU "Software\Classes\yutong-wechat-share" ""
        DeleteRegKey /ifempty HKCU "Software\Classes\yutong-wechat-share"
      ${endIf}
    ${endIf}
    Pop $R0
  ${endIf}
!macroend
