param(
  [string]$Remote = "root@192.168.0.107",
  [ValidateSet("Deploy", "Start", "Stop", "Restart", "Status")]
  [string]$Action = "Deploy",
  [switch]$SkipBuild,
  [switch]$Clean
)

# Windows PowerShell turns native stderr (Cargo writes progress there) into
# ErrorRecords. Keep native output non-terminating and check exit codes below.
$ErrorActionPreference = "Continue"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$sshOptions = @("-o", "BatchMode=yes")

function Invoke-Remote([string]$command) {
  & ssh @sshOptions $Remote $command
  if ($LASTEXITCODE -ne 0) { throw "remote command failed with exit code $LASTEXITCODE" }
}

if ($Action -eq "Deploy") {
  if (-not $SkipBuild) {
    # Ship the latest committed source, never the working tree or secrets.
    $archive = Join-Path $env:TEMP "coco-im-deploy-source.zip"
    if (Test-Path $archive) { Remove-Item -Force $archive }
    & git -C $root archive --format=zip -o $archive HEAD
    if ($LASTEXITCODE -ne 0) { throw "git archive failed" }
    & scp @sshOptions $archive "${Remote}:/root/coco-deploy-source.zip"
    if ($LASTEXITCODE -ne 0) { throw "scp failed" }
    Invoke-Remote "mkdir -p /root/coco-im-src && rm -rf /root/coco-im-src/server /root/coco-im-src/scripts /root/coco-im-src/deploy && unzip -q -o /root/coco-deploy-source.zip -d /root/coco-im-src && chmod +x /root/coco-im-src/scripts/*.sh"
    if ($Clean) {
      Invoke-Remote "/root/coco-im-src/scripts/remote-cargo.sh clean"
    }
    # Cargo, tests and release builds run only on the server inside the toolchain container.
    Invoke-Remote "/root/coco-im-src/scripts/remote-cargo.sh build --release"
  }
  & scp @sshOptions (Join-Path $root "deploy\remote-run.sh") "${Remote}:/root/coco-im-deploy/remote-run.sh"
  if ($LASTEXITCODE -ne 0) { throw "scp remote-run.sh failed" }
  Invoke-Remote "chmod +x /root/coco-im-deploy/remote-run.sh && /root/coco-im-deploy/remote-run.sh restart"
  exit 0
}

& scp @sshOptions (Join-Path $root "deploy\remote-run.sh") "${Remote}:/root/coco-im-deploy/remote-run.sh"
if ($LASTEXITCODE -ne 0) { throw "scp remote-run.sh failed" }
Invoke-Remote "chmod +x /root/coco-im-deploy/remote-run.sh && /root/coco-im-deploy/remote-run.sh $($Action.ToLower())"
