Option Explicit

Dim electronPath, widgetDir, shell, wmi

If WScript.Arguments.Count < 2 Then
  WScript.Quit 2
End If

electronPath = WScript.Arguments(0)
widgetDir = WScript.Arguments(1)
Set shell = CreateObject("WScript.Shell")
Set wmi = GetObject("winmgmts:\\.\root\cimv2")

Function Quote(value)
  Quote = Chr(34) & value & Chr(34)
End Function

Function ChatGptIsRunning()
  Dim processes
  Set processes = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = 'ChatGPT.exe' OR Name = 'Antigravity.exe'")
  ChatGptIsRunning = (processes.Count > 0)
End Function

Function WidgetIsRunning()
  Dim processes, process, commandLine
  WidgetIsRunning = False
  Set processes = wmi.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name = 'electron.exe'")
  For Each process In processes
    commandLine = ""
    If Not IsNull(process.CommandLine) Then commandLine = process.CommandLine
    If InStr(1, commandLine, widgetDir, vbTextCompare) > 0 Then
      WidgetIsRunning = True
      Exit Function
    End If
  Next
End Function

Do
  If ChatGptIsRunning() And Not WidgetIsRunning() Then
    shell.Run Quote(electronPath) & " " & Quote(widgetDir), 0, False
    WScript.Sleep 5000
  Else
    WScript.Sleep 3000
  End If
Loop
