# DSH keep-awake helper (Windows).
#
# Holds system and display wake requests on this thread while the parent DSH
# Host keeps the stdin pipe open. Requests are released when the parent closes
# the pipe, when this process exits, or when the system terminates the process.
#
# ES_SYSTEM_REQUIRED prevents idle system sleep. ES_DISPLAY_REQUIRED also keeps
# the display on: on Modern Standby (S0 low-power idle) systems, letting the
# display idle timer turn the screen off can enter Modern Standby and suspend
# running work even though the system request alone would normally block idle
# sleep. Both flags are cleared together on release.

$ErrorActionPreference = 'Stop'

try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace DshKeepAwake {
    public static class Native {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint SetThreadExecutionState(uint esFlags);
    }
}
'@
} catch {
    [Console]::Error.WriteLine("keep-awake: could not load the power API: " + $_.Exception.Message)
    exit 2
}

$ES_CONTINUOUS = [uint32]2147483648
$ES_SYSTEM_REQUIRED = [uint32]1
$ES_DISPLAY_REQUIRED = [uint32]2
$flags = $ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED -bor $ES_DISPLAY_REQUIRED

$previous = [DshKeepAwake.Native]::SetThreadExecutionState($flags)
if ($previous -eq 0) {
    [Console]::Error.WriteLine("keep-awake: SetThreadExecutionState failed with win32 error " + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
    exit 3
}

[Console]::Out.WriteLine('LOCKED')
[Console]::Out.Flush()

try {
    # Blocks until the parent closes stdin (release, Host exit, or crash).
    [Console]::In.ReadToEnd() | Out-Null
} catch {
    # A broken pipe is a normal release path.
}

try {
    [void][DshKeepAwake.Native]::SetThreadExecutionState($ES_CONTINUOUS)
} catch {
}
exit 0
