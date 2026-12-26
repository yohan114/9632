# WorkshopOne - daily off-site copy of the newest PostgreSQL 16+ backup, pulled to a Windows PC.
#
# WHY. The server takes a logical pg_dump custom-format snapshot (`workshopone-pg-*.dump` + `.sha256`
# + `.manifest.json`) every 30 minutes, but all of them sit on the server itself. That covers a mistake
# in the app; it covers nothing about losing the server - a provider failure, a deleted VM, or a
# ransomware attack on the machine. This script copies the newest verified PostgreSQL dump (and its
# `.sha256` / `.manifest.json` sidecars) to a PC in the office once a day, verifies the PGDMP archive
# header and SHA-256 byte-for-byte on both ends, and keeps 30 days.
#
# ENCRYPTION KEYS (CRITICAL):
#   PostgreSQL dumps do NOT contain `data/mfa.key` or `data/hydraulic_labour_bill.key`.
#   Back up those two 64-hex key files offline in a separate encrypted vault/USB so restored
#   backups can decrypt user TOTP secrets and closed Hydraulic Labour Bill archives.
#
# ONE-TIME SETUP (see deploy/VPS.md, "Backups"):
#   1. On the server, an ordinary account with no sudo that can read the backups but change nothing:
#        sudo adduser --disabled-password --gecos "" wo-backup && sudo usermod -aG workshopone wo-backup
#   2. On this PC, a key with no passphrase for that account only, and install it on the server:
#        ssh-keygen -t ed25519 -f $HOME\.ssh\wo_backup -N '""'
#        type $HOME\.ssh\wo_backup.pub | ssh <your-admin-user>@<server-ip> "sudo mkdir -p /home/wo-backup/.ssh && sudo tee -a /home/wo-backup/.ssh/authorized_keys >/dev/null && sudo chown -R wo-backup: /home/wo-backup/.ssh && sudo chmod 700 /home/wo-backup/.ssh && sudo chmod 600 /home/wo-backup/.ssh/authorized_keys"
#   3. Test by hand (adjust -RemoteDir to /opt/workshopone-unified/backups for unified installs):
#        powershell -ExecutionPolicy Bypass -File D:\WorkshopOne-offsite\offsite-pull.ps1
#   4. Schedule it daily (runs when the PC is next on, if it was off at the time):
#        $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File "D:\WorkshopOne-offsite\offsite-pull.ps1"'
#        $t = New-ScheduledTaskTrigger -Daily -At 12:30pm
#        $s = New-ScheduledTaskSettingsSet -StartWhenAvailable
#        Register-ScheduledTask -TaskName 'WorkshopOne off-site backup' -Action $a -Trigger $t -Settings $s
#
# The copies hold the company's whole database. Keep this folder on a drive with BitLocker on, and
# do not put it in a folder that syncs to a personal cloud account.

param(
  [string]$Server    = 'wo-backup@20.204.51.43',   # the server's own address: SSH does not go through Cloudflare
  [string]$Key       = "$HOME\.ssh\wo_backup",
  [string]$RemoteDir = '/opt/workshopone/backups', # use '/opt/workshopone-unified/backups' on unified VPS installs
  [string]$LocalDir  = 'D:\WorkshopOne-offsite',
  [int]$KeepDays     = 30
)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $LocalDir | Out-Null
$log = Join-Path $LocalDir 'offsite-pull.log'
function Log($msg) { $line = "$(Get-Date -Format s)  $msg"; Add-Content -Path $log -Value $line; Write-Output $line }

$ssh = @('-i', $Key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20')

function Test-PgDumpHeader([string]$FilePath) {
  $stream = [System.IO.File]::OpenRead($FilePath)
  try {
    $buf = New-Object byte[] 5
    $read = $stream.Read($buf, 0, 5)
    if ($read -lt 5) { return $false }
    return ([System.Text.Encoding]::ASCII.GetString($buf) -eq 'PGDMP')
  } finally {
    $stream.Dispose()
  }
}

try {
  # The newest PostgreSQL custom-format dump at least 2 minutes old (never one still being written).
  $name = (& ssh @ssh $Server "find '$RemoteDir' -maxdepth 1 -name 'workshopone-pg-*.dump' -mmin +2 -printf '%f\n' | sort | tail -n 1").Trim()
  if (-not $name) { throw "No finished PostgreSQL dump (workshopone-pg-*.dump) found in $RemoteDir on the server." }

  $dest = Join-Path $LocalDir $name
  if (Test-Path $dest) { Log "SKIP  $name already copied"; exit 0 }

  $remoteHashLine = (& ssh @ssh $Server "sha256sum '$RemoteDir/$name'")
  if ($LASTEXITCODE -ne 0 -or -not $remoteHashLine) { throw "sha256sum failed on server for $name" }
  $remoteHash = ($remoteHashLine -split '\s+')[0].ToLower()

  & scp @ssh "${Server}:$RemoteDir/$name" "$dest.part"
  if ($LASTEXITCODE -ne 0) { throw "scp failed with exit code $LASTEXITCODE" }

  if (-not (Test-PgDumpHeader "$dest.part")) {
    Remove-Item "$dest.part" -Force
    throw "Invalid PostgreSQL custom archive header (expected PGDMP) for $name - copy discarded."
  }

  $localHash = (Get-FileHash -Algorithm SHA256 "$dest.part").Hash.ToLower()
  if ($localHash -ne $remoteHash) {
    Remove-Item "$dest.part" -Force
    throw "Checksum mismatch for $name (server $remoteHash, copy $localHash) - copy discarded."
  }
  Move-Item "$dest.part" $dest

  # Copy optional .sha256 and .manifest.json sidecars alongside the dump when present.
  foreach ($ext in @('.sha256', '.manifest.json')) {
    $sidecarName = "$name$ext"
    $sidecarDest = Join-Path $LocalDir $sidecarName
    $hasSidecar = (& ssh @ssh $Server "test -f '$RemoteDir/$sidecarName' && echo yes || echo no").Trim()
    if ($hasSidecar -eq 'yes') {
      & scp @ssh "${Server}:$RemoteDir/$sidecarName" "$sidecarDest.part"
      if ($LASTEXITCODE -eq 0) {
        if ($ext -eq '.sha256') {
          $sidecarHash = ((Get-Content "$sidecarDest.part" -Raw).Trim() -split '\s+')[0].ToLower()
          if ($sidecarHash -and $sidecarHash -ne $localHash) {
            Remove-Item "$sidecarDest.part" -Force
            throw "Sidecar .sha256 mismatch for $name (sidecar $sidecarHash, dump $localHash)."
          }
        }
        Move-Item "$sidecarDest.part" $sidecarDest -Force
      } elseif (Test-Path "$sidecarDest.part") {
        Remove-Item "$sidecarDest.part" -Force
      }
    }
  }

  $mb = [math]::Round((Get-Item $dest).Length / 1MB, 1)
  Log "OK    $name  $mb MB  sha256 $localHash"

  # Keep $KeepDays days, but never delete the newest good copy, whatever its age.
  $old = Get-ChildItem $LocalDir -Filter 'workshopone-pg-*.dump' | Sort-Object Name | Select-Object -SkipLast 1 |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$KeepDays) }
  foreach ($f in $old) {
    Remove-Item $f.FullName -Force
    foreach ($ext in @('.sha256', '.manifest.json')) {
      $sc = "$($f.FullName)$ext"
      if (Test-Path $sc) { Remove-Item $sc -Force }
    }
    Log "PRUNE $($f.Name)"
  }
  exit 0
}
catch {
  Log "FAIL  $($_.Exception.Message)"
  exit 1
}
