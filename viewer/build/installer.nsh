!macro customInstall
  ; User-editable folders (motions/timer/fureai) live under
  ; %APPDATA%\dear-vrm, created by the app on first run. They used to
  ; be under resources\, which is not writable in Program Files.
  ; Skip the prompt entirely when Ollama is already installed
  ; (otherwise it nags on every update).
  ${If} ${FileExists} "$LOCALAPPDATA\Programs\Ollama\ollama.exe"
  ${OrIf} ${FileExists} "$PROGRAMFILES64\Ollama\ollama.exe"
  ${OrIf} ${FileExists} "$PROGRAMFILES\Ollama\ollama.exe"
    Goto skipOllama
  ${EndIf}
  MessageBox MB_YESNO "OllamaとGemma3 4Bも一緒にインストールしますか？$\n（会話機能に必要です。後からでも入れられます）" IDNO skipOllama
    ExecWait 'powershell -NoProfile -Command "winget install -e --id Ollama.Ollama --accept-source-agreements --accept-package-agreements; ollama pull gemma3:4b"'
  skipOllama:
!macroend

!macro customRemoveFiles
  ${If} ${isUpdated}
    ; Update: delete the app files but keep resources\motions, resources\timer and resources\fureai
    ; (legacy user files; the app migrates them into %APPDATA%\dear-vrm on first run).
    Delete "$INSTDIR\*.exe"
    Delete "$INSTDIR\*.dll"
    Delete "$INSTDIR\*.pak"
    Delete "$INSTDIR\*.dat"
    Delete "$INSTDIR\*.bin"
    Delete "$INSTDIR\*.json"
    RMDir /r "$INSTDIR\locales"
    Delete "$INSTDIR\resources\app.asar"
    Delete "$INSTDIR\resources\elevate.exe"
    Delete "$INSTDIR\resources\vroid-credentials.json"
    RMDir /r "$INSTDIR\resources\whisper"
    RMDir /r "$INSTDIR\resources\sample-motions"
    RMDir /r "$INSTDIR\resources\sample-voices"
  ${Else}
    RMDir /r $INSTDIR
    ; Uninstall (not update): remove downloaded Whisper models.
    ; Settings in %APPDATA%\dear-vrm are kept.
    RMDir /r "$APPDATA\dear-vrm\models"
  ${EndIf}
!macroend

; Finish page with a desktop-shortcut checkbox. The shortcut is not
; created during install (createDesktopShortcut: false); checking the
; box creates it. Its initial state follows whether the shortcut
; already exists, so updates do not resurrect a deleted shortcut.
!macro customFinishPage
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif
  !define MUI_FINISHPAGE_SHOWREADME ""
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "デスクトップにショートカットを作成する"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "CreateDesktopShortcut"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW "InitDesktopShortcutCheckbox"
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE "RemoveDesktopShortcutIfUnchecked"
  !insertmacro MUI_PAGE_FINISH
  Function InitDesktopShortcutCheckbox
    ${if} ${FileExists} "$newDesktopLink"
      ${NSD_Check} $mui.FinishPage.ShowReadme
    ${else}
      ${NSD_Uncheck} $mui.FinishPage.ShowReadme
    ${endIf}
  FunctionEnd
  Function CreateDesktopShortcut
    ${ifNot} ${FileExists} "$newDesktopLink"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${endIf}
  FunctionEnd
  Function RemoveDesktopShortcutIfUnchecked
    ${NSD_GetState} $mui.FinishPage.ShowReadme $0
    ${if} $0 <> ${BST_CHECKED}
      WinShell::UninstShortcut "$newDesktopLink"
      Delete "$newDesktopLink"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${endIf}
  FunctionEnd
!macroend
