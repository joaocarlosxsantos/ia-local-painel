param(
  [Parameter(Mandatory = $true)]
  [string]$Executable,

  [Parameter(Mandatory = $true)]
  [string]$ArgsBase64
)

$ErrorActionPreference = 'Stop'

$argsJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($ArgsBase64))
$rawArgs = ConvertFrom-Json -InputObject $argsJson
$argList = @()
if ($null -ne $rawArgs) {
  if ($rawArgs -is [System.Array]) {
    $argList = @($rawArgs | ForEach-Object { [string]$_ })
  } else {
    $argList = @([string]$rawArgs)
  }
}

function Quote-Win32Arg([string]$Arg) {
  if ($Arg.Length -eq 0) { return '""' }
  if ($Arg -notmatch '[\s"]') { return $Arg }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $backslashes = 0
  for ($i = 0; $i -lt $Arg.Length; $i++) {
    $c = $Arg[$i]
    if ($c -eq '\') {
      $backslashes++
    } elseif ($c -eq '"') {
      [void]$sb.Append('\', $backslashes * 2 + 1)
      [void]$sb.Append('"')
      $backslashes = 0
    } else {
      if ($backslashes -gt 0) {
        [void]$sb.Append('\', $backslashes)
        $backslashes = 0
      }
      [void]$sb.Append($c)
    }
  }
  if ($backslashes -gt 0) {
    [void]$sb.Append('\', $backslashes * 2)
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

$conhostPath = Join-Path $env:SystemRoot 'System32\conhost.exe'
$allParts = @($conhostPath, $Executable) + $argList
$cmdLine = ($allParts | ForEach-Object { Quote-Win32Arg $_ }) -join ' '

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HiddenConsoleLauncher {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(
    string lpApplicationName,
    string lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    int dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );

  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr hObject);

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

  public static int LaunchHidden(string cmdLine, string workingDir) {
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(si);
    si.dwFlags = 1; // STARTF_USESHOWWINDOW
    si.wShowWindow = 0; // SW_HIDE
    PROCESS_INFORMATION pi;
    // CREATE_NEW_CONSOLE (0x10) | CREATE_BREAKAWAY_FROM_JOB (0x01000000)
    // Nunca faz fallback sem breakaway para não prender o servidor ao job do pai.
    int flags = 0x10 | 0x01000000;
    bool ok = CreateProcess(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, workingDir, ref si, out pi);
    if (!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    return pi.dwProcessId;
  }

  public static bool DisableCloseOnConsoleWindow(uint targetPid) {
    IntPtr found = IntPtr.Zero;
    var sb = new StringBuilder(256);
    EnumWindows((hWnd, lParam) => {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid == targetPid) {
        sb.Clear();
        GetClassName(hWnd, sb, sb.Capacity);
        if (sb.ToString() == "ConsoleWindowClass") {
          found = hWnd;
          return false;
        }
      }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return false;
    IntPtr menu = GetSystemMenu(found, false);
    if (menu != IntPtr.Zero) {
      DeleteMenu(menu, 0xF060, 0); // SC_CLOSE
      DrawMenuBar(found);
    }
    return true;
  }
}
'@

$workingDir = if ($env:USERPROFILE -and (Test-Path $env:USERPROFILE)) { $env:USERPROFILE } else { Split-Path -Parent $Executable }
$conPid = [HiddenConsoleLauncher]::LaunchHidden($cmdLine, $workingDir)

# Aguarda brevemente o processo filho anexado ao console e desabilita o X (SC_CLOSE)
$deadline = (Get-Date).AddMilliseconds(2000)
while ((Get-Date) -lt $deadline) {
  $child = Get-CimInstance Win32_Process -Filter "ParentProcessId=$conPid" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($child) {
    if ([HiddenConsoleLauncher]::DisableCloseOnConsoleWindow([uint32]$child.ProcessId)) {
      break
    }
  }
  Start-Sleep -Milliseconds 100
}

@{ ok = $true; conhostPid = $conPid } | ConvertTo-Json -Compress
