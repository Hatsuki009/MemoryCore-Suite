' memorycore Studio silent background launcher (SW_HIDE = 0, no console window, idempotent)
Option Explicit

Dim fso, shell, scriptDir, repoRoot, binEntry, memDir, logFile, host, port, nodeExe, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoRoot = fso.GetParentFolderName(scriptDir)
binEntry = fso.BuildPath(fso.BuildPath(repoRoot, "bin"), "mem-ui.mjs")

host = shell.ExpandEnvironmentStrings("%MEMORYCORE_HOST%")
If host = "" Or host = "%MEMORYCORE_HOST%" Then host = "127.0.0.1"

port = shell.ExpandEnvironmentStrings("%MEMORYCORE_PORT%")
If port = "" Or port = "%MEMORYCORE_PORT%" Then port = "3737"

memDir = shell.ExpandEnvironmentStrings("%MEMORYCORE_DIR%")
If memDir = "" Or memDir = "%MEMORYCORE_DIR%" Then
  memDir = fso.BuildPath(repoRoot, "memory")
End If
If Not fso.FolderExists(memDir) Then
  On Error Resume Next
  fso.CreateFolder memDir
  On Error GoTo 0
End If
logFile = fso.BuildPath(memDir, "studio.log")

Function IsReady(url)
  On Error Resume Next
  Dim xhr, ok
  ok = False
  Set xhr = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Then
    Err.Clear
    Set xhr = CreateObject("WinHttp.WinHttpRequest.5.1")
  End If
  If Err.Number = 0 Then
    xhr.SetTimeouts 800, 800, 800, 800
    xhr.Open "GET", url, False
    xhr.Send
    If Err.Number = 0 Then
      If xhr.Status = 200 Then ok = True
    End If
  End If
  IsReady = ok
  On Error GoTo 0
End Function

If IsReady("http://" & host & ":" & port & "/api/ping") Or IsReady("http://" & host & ":" & port & "/api/state") Then
  WScript.Quit 0
End If

nodeExe = shell.ExpandEnvironmentStrings("%MEMORYCORE_NODE_PATH%")
If nodeExe = "" Or nodeExe = "%MEMORYCORE_NODE_PATH%" Or Not fso.FileExists(nodeExe) Then
  nodeExe = "node.exe"
End If

shell.CurrentDirectory = repoRoot
cmd = "cmd.exe /c """"" & nodeExe & """ """ & binEntry & """ --dir """ & memDir & """ --host " & host & " --port " & port & " >> """ & logFile & """ 2>&1"""
shell.Run cmd, 0, False
