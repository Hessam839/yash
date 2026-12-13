# Run in a Windows test account without YASH installed.
param([Parameter(Mandatory = $true)][string]$Installer)
$ErrorActionPreference = 'Stop'
$installerExe = (Resolve-Path -LiteralPath $Installer).Path
$appId = '{A1B2C3D4-E5F6-47A8-9012-3456789ABCDE}_is1'
if (@('HKCU:', 'HKLM:') | Where-Object { Test-Path "$_\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId" }) {
    throw 'Use an account without YASH installed.'
}
$dir = Join-Path ([IO.Path]::GetTempPath()) ('YASH PATH smoke ' + [guid]::NewGuid())
$envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
function UserPath {
    [string]$envKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
}
function RunExe($exe, $arguments) {
    $process = Start-Process -FilePath $exe -ArgumentList $arguments -PassThru -Wait
    if ($process.ExitCode -ne 0) { throw "$exe exited with $($process.ExitCode)" }
}
$before = UserPath
$expected = if ($before) { "$before;$dir" } else { $dir }
$uninstaller = Join-Path $dir 'unins000.exe'
$silent = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
try {
    foreach ($attempt in 1..2) {
        RunExe $installerExe "$silent /DIR=`"$dir`""
        if ((UserPath) -cne $expected) { throw "Unexpected user PATH after install $attempt" }
    }
    RunExe $uninstaller $silent
    if ((UserPath) -cne $before) { throw 'Uninstall did not restore original user PATH.' }
    'Installer PATH smoke passed.'
} finally {
    if (Test-Path -LiteralPath $uninstaller) { RunExe $uninstaller $silent }
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    $envKey.Dispose()
}
