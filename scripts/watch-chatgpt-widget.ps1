param(
  [Parameter(Mandatory = $true)]
  [string]$ElectronPath,

  [Parameter(Mandatory = $true)]
  [string]$WidgetDir
)

$ErrorActionPreference = "SilentlyContinue"
$mutex = New-Object System.Threading.Mutex($false, "Local\CodexStatusWidgetWatchdog")
if (-not $mutex.WaitOne(0, $false)) {
  exit 0
}

function Test-ChatGptRunning {
  return ($null -ne (Get-Process -Name "ChatGPT" -ErrorAction SilentlyContinue | Select-Object -First 1)) -or
         ($null -ne (Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Select-Object -First 1))
}

function Test-WidgetRunning {
  $process = Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" |
    Where-Object { $_.CommandLine -like "*$WidgetDir*" } |
    Select-Object -First 1
  return $null -ne $process
}

try {
  while ($true) {
    if ((Test-ChatGptRunning) -and -not (Test-WidgetRunning)) {
      if ((Test-Path -LiteralPath $ElectronPath) -and (Test-Path -LiteralPath $WidgetDir)) {
        Start-Process -FilePath $ElectronPath `
          -ArgumentList ('"' + $WidgetDir + '"') `
          -WorkingDirectory $WidgetDir `
          -WindowStyle Hidden
      }
      Start-Sleep -Seconds 5
    } else {
      Start-Sleep -Seconds 3
    }
  }
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
