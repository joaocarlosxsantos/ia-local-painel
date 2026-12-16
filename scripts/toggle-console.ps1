param(
  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 2147483647)]
  [int]$TargetPid,

  [Parameter(Mandatory = $false)]
  [ValidateSet('toggle', 'show', 'hide', 'status')]
  [string]$Action = 'toggle'
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ConsoleWindowCtl {
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetSystemMenu(IntPtr hWnd, bool bRevert);

  [DllImport("user32.dll")]
  public static extern bool DeleteMenu(IntPtr hMenu, uint uPosition, uint uFlags);

  [DllImport("user32.dll")]
  public static extern bool DrawMenuBar(IntPtr hWnd);

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  public static IntPtr FindConsoleWindow(uint[] candidatePids) {
    IntPtr found = IntPtr.Zero;
    var sb = new StringBuilder(256);
    EnumWindows((hWnd, lParam) => {
      uint winPid;
      GetWindowThreadProcessId(hWnd, out winPid);
      for (int i = 0; i < candidatePids.Length; i++) {
        if (winPid == candidatePids[i]) {
          sb.Clear();
          GetClassName(hWnd, sb, sb.Capacity);
          if (sb.ToString() == "ConsoleWindowClass") {
            found = hWnd;
            return false;
          }
        }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static void DisableClose(IntPtr hWnd) {
    IntPtr menu = GetSystemMenu(hWnd, false);
    if (menu != IntPtr.Zero) {
      DeleteMenu(menu, 0xF060, 0); // SC_CLOSE
      DrawMenuBar(hWnd);
    }
  }
}
'@

$candidates = New-Object System.Collections.Generic.List[uint32]
$candidates.Add([uint32]$TargetPid)
$children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$TargetPid" -ErrorAction SilentlyContinue
foreach ($c in $children) {
  $candidates.Add([uint32]$c.ProcessId)
}

$hwnd = [ConsoleWindowCtl]::FindConsoleWindow($candidates.ToArray())
if ($hwnd -eq [IntPtr]::Zero) {
  @{ ok = $false; found = $false; visible = $false } | ConvertTo-Json -Compress
  exit 0
}

[ConsoleWindowCtl]::DisableClose($hwnd)
$isVisible = [ConsoleWindowCtl]::IsWindowVisible($hwnd)

if ($Action -eq 'toggle') {
  if ($isVisible) {
    [ConsoleWindowCtl]::ShowWindowAsync($hwnd, 0) | Out-Null
    Start-Sleep -Milliseconds 60
  } else {
    [ConsoleWindowCtl]::ShowWindowAsync($hwnd, 5) | Out-Null
    [ConsoleWindowCtl]::SetForegroundWindow($hwnd) | Out-Null
    Start-Sleep -Milliseconds 60
  }
} elseif ($Action -eq 'show') {
  [ConsoleWindowCtl]::ShowWindowAsync($hwnd, 5) | Out-Null
  [ConsoleWindowCtl]::SetForegroundWindow($hwnd) | Out-Null
  Start-Sleep -Milliseconds 60
} elseif ($Action -eq 'hide') {
  [ConsoleWindowCtl]::ShowWindowAsync($hwnd, 0) | Out-Null
  Start-Sleep -Milliseconds 60
}

$isVisible = [ConsoleWindowCtl]::IsWindowVisible($hwnd)
@{ ok = $true; found = $true; visible = [bool]$isVisible } | ConvertTo-Json -Compress
