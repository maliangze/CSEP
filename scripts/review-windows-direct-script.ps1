[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $UserDataDir,
    [ValidatePattern('^[a-f0-9]{32}$')][string] $ReviewedRun
)

# Offline support operation. A reboot stops local processes, not external side effects.
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or $UserDataDir -notmatch '^[A-Za-z]:\\') { throw 'Expected a local Windows profile.' }
$profileRoot = [IO.Path]::GetFullPath($UserDataDir)
$root = [IO.Path]::Combine($profileRoot, 'script-staging', 'v1')
function Assert-Directory([string] $Path) {
    for ($item = [IO.DirectoryInfo]::new($Path); $null -ne $item; $item = $item.Parent) {
        if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid or redirected directory.' }
    }
}
function Get-Digest([string] $Text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

Assert-Directory $root
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Use the original non-elevated desktop account.'
}
$created = $false
$mutex = [Threading.Mutex]::new($true, ('Global\CSEP.DirectScript.v1.' + $identity.User.Value), [ref]$created)
try {
    if (!$created) { throw 'Direct execution is busy.' }
    $file = Join-Path $root 'direct-pending-v1.json'
    $record = [IO.FileInfo]::new($file)
    if (!$record.Exists -or $record.Length -gt 512 -or ($record.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Missing or invalid pending record.'
    }
    # Deny writers during review. Only the exact canonical record emitted by ScriptStagingStore is eligible.
    $stream = [IO.File]::Open($file, 'Open', 'Read', 'Read, Delete')
    try {
        $buffer = [byte[]]::new(513)
        $length = $stream.Read($buffer, 0, $buffer.Length)
        $text = [Text.Encoding]::UTF8.GetString($buffer, 0, $length)
        if ($length -ne $record.Length -or $text -cnotmatch '\A\{"version":1,"owner":"([a-f0-9]{64})","id":"([a-f0-9]{32})"\}\z') {
            throw 'Malformed pending record.'
        }
        $ownerHash = $Matches[1]
        $run = $Matches[2]
        $owners = @([IO.Directory]::EnumerateDirectories($root) | Where-Object {
            [IO.Path]::GetFileName($_) -cmatch '^[a-f0-9]{64}$' -and (Get-Digest $_) -ceq $ownerHash
        })
        if ($owners.Count -ne 1) { throw 'Pending record is not bound to this profile.' }
        $stage = [IO.Path]::Combine($owners[0], 'active', $run)
        Assert-Directory $stage
        $boot = (Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 10).LastBootUpTime.ToUniversalTime()
        $cutoff = $boot.AddMinutes(-1)
        $priorBoot = $boot -lt [DateTime]::UtcNow -and $record.CreationTimeUtc -lt $cutoff -and $record.LastWriteTimeUtc -lt $cutoff -and
            [IO.Directory]::GetCreationTimeUtc($stage) -lt $cutoff
        if (!$ReviewedRun) {
            [pscustomobject]@{ run = $run; priorBoot = $priorBoot; action = 'inspect-only' } | ConvertTo-Json -Compress
            return
        }
        if ($run -cne $ReviewedRun -or !$priorBoot) { throw 'Review the matching run and restart Windows before archiving.' }
        Assert-Directory $stage
        $current = [IO.FileInfo]::new($file)
        if (!$current.Exists -or ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $current.CreationTimeUtc -ne $record.CreationTimeUtc -or $current.LastWriteTimeUtc -ne $record.LastWriteTimeUtc -or
            $current.Length -ne $length -or [IO.File]::ReadAllText($file) -cne $text) { throw 'Pending record changed.' }
        # File.Move does not overwrite a prior review. Leave the stage and all task/operation records untouched.
        [IO.File]::Move($file, (Join-Path $root "direct-reviewed-$run.json"))
        [pscustomobject]@{ run = $run; action = 'archived'; outcome = 'unknown' } | ConvertTo-Json -Compress
    } finally { $stream.Dispose() }
} finally {
    if ($created) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    $identity.Dispose()
}
