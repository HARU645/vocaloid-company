# ChatGPT에서 이 서버를 쓰기 위한 OpenAI Secure MCP Tunnel 연결 스크립트.
# 설정과 키는 저장소 밖에 둔다. 키는 Windows 자격 증명 관리자에만 저장하고 화면과 파일에 남기지 않는다.
[CmdletBinding(DefaultParameterSetName = 'Start')]
param(
    [Parameter(ParameterSetName = 'Setup', Mandatory)][switch]$Setup,
    [Parameter(ParameterSetName = 'Setup', Mandatory)][string]$TunnelId,
    [Parameter(ParameterSetName = 'Setup')][string]$ClientPath,
    # 이미 저장해 둔 터널 키를 같이 쓸 때 그 자격 증명 이름을 넣는다.
    [Parameter(ParameterSetName = 'Setup')][string]$KeyName = 'vocaloid-company/OpenAI/Tunnel',
    [Parameter(ParameterSetName = 'SaveKey', Mandatory)][switch]$SaveKey,
    [Parameter(ParameterSetName = 'Status', Mandatory)][switch]$Status,
    [Parameter(ParameterSetName = 'Stop', Mandatory)][switch]$Stop
)
$ErrorActionPreference = 'Stop'

$alias = 'vocaloid-company'
$ownKeyName = 'vocaloid-company/OpenAI/Tunnel'
$stateDir = if ($env:VOCALOID_TUNNEL_DIR) { $env:VOCALOID_TUNNEL_DIR } else { Join-Path $env:USERPROFILE '.vocaloid-company\tunnel' }
$configFile = Join-Path $stateDir 'config.json'
$serverJs = Join-Path (Split-Path $PSScriptRoot -Parent) 'dist\main.js'

function Stop-WithMessage([string]$message) {
    Write-Host $message -ForegroundColor Yellow
    exit 1
}

function Hide-Key([string]$text) { $text -replace 'sk-[A-Za-z0-9_-]+', 'sk-***' }

# Windows PowerShell 5.1은 'Stop'일 때 외부 프로그램의 stderr를 예외로 바꾸므로 호출하는 동안만 푼다.
function Invoke-Client([string[]]$arguments) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $script:client @arguments 2>&1 | ForEach-Object { "$_" }
        return [pscustomobject]@{ Code = $LASTEXITCODE; Text = ($output -join "`n") }
    } finally { $ErrorActionPreference = $previous }
}

# 한 번도 연결한 적이 없으면 별칭이 없어 status가 실패한다. 이때는 $null.
function Get-Runtime {
    $r = Invoke-Client @('runtimes', 'status', $alias, '--json')
    if ($r.Code -ne 0) { return $null }
    try { return ($r.Text | ConvertFrom-Json) } catch { return $null }
}

# tunnel-client의 ready는 키나 터널 ID가 틀려도 true다(2026-12-16 실측). OpenAI에 실제로 닿았는지는 마지막 폴링 성공 시각으로 본다.
function Get-LastPoll($runtime) {
    if (-not ($runtime -and $runtime.process_running -and $runtime.health_url)) { return $null }
    try { $metrics = (Invoke-WebRequest -Uri "$($runtime.health_url.TrimEnd('/'))/metrics" -UseBasicParsing -TimeoutSec 5).Content } catch { return $null }
    if ($metrics -notmatch '(?m)^commands_poll_last_successful_timestamp_seconds(?:\{[^}]*\})? (\S+)') { return $null }
    $seconds = [double]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture)
    if ($seconds -le 0) { return $null }
    return [DateTimeOffset]::FromUnixTimeSeconds([long]$seconds)
}

function Test-Connected($runtime) {
    $last = Get-LastPoll $runtime
    return [bool]($last -and ([DateTimeOffset]::UtcNow - $last).TotalSeconds -lt 120)
}

function Add-VaultType {
    if ('VocaloidVault' -as [type]) { return }
    Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class VocaloidVault {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct Credential {
    public UInt32 Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize;
    public IntPtr CredentialBlob;
    public UInt32 Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("Advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("Advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref Credential credential, uint flags);
  [DllImport("Advapi32.dll", EntryPoint = "CredFree")]
  private static extern void CredFree(IntPtr buffer);
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) {
      int code = Marshal.GetLastWin32Error();
      if (code == 1168) return null;
      throw new Win32Exception(code);
    }
    try {
      Credential c = (Credential)Marshal.PtrToStructure(p, typeof(Credential));
      return Marshal.PtrToStringUni(c.CredentialBlob, (int)c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
  public static void Save(string target, string secret) {
    IntPtr p = Marshal.StringToCoTaskMemUni(secret);
    try {
      Credential c = new Credential();
      c.Type = 1; c.TargetName = target; c.UserName = "vocaloid-company";
      c.CredentialBlob = p; c.CredentialBlobSize = (UInt32)(secret.Length * 2); c.Persist = 2;
      if (!CredWrite(ref c, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.ZeroFreeCoTaskMemUnicode(p); }
  }
}
"@
}

if ($SaveKey) {
    $secure = Read-Host '터널용 API 키를 붙여 넣으세요 (화면에 보이지 않음)' -AsSecureString
    $plain = [System.Net.NetworkCredential]::new('', $secure).Password.Trim()
    if (-not $plain.StartsWith('sk-')) { Stop-WithMessage '키가 sk-로 시작하지 않아 저장하지 않았습니다. 키를 다시 복사해 실행하세요.' }
    Add-VaultType
    [VocaloidVault]::Save($ownKeyName, $plain)
    Write-Host "자격 증명 관리자에 저장했습니다: $ownKeyName" -ForegroundColor Green
    exit 0
}

if ($Setup) {
    if ($TunnelId -notmatch '^tunnel_[0-9a-f]{32}$') { Stop-WithMessage '터널 ID 형식이 아닙니다. Platform의 터널 설정에서 tunnel_로 시작하는 ID를 복사하세요.' }
    if (-not $ClientPath) {
        $found = Get-Command tunnel-client -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $found) { Stop-WithMessage 'PATH에 tunnel-client가 없습니다. -ClientPath로 tunnel-client.exe의 경로를 넣으세요.' }
        $ClientPath = $found.Source
    }
    if (-not (Test-Path -LiteralPath $ClientPath -PathType Leaf)) { Stop-WithMessage "tunnel-client를 찾지 못했습니다: $ClientPath. 경로를 확인하세요." }
    New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
    [ordered]@{ tunnel_id = $TunnelId; client = (Resolve-Path -LiteralPath $ClientPath).ProviderPath; key_name = $KeyName } |
        ConvertTo-Json | Set-Content -LiteralPath $configFile -Encoding UTF8
    Write-Host "설정을 저장했습니다: $configFile" -ForegroundColor Green
    exit 0
}

if (-not (Test-Path -LiteralPath $configFile)) { Stop-WithMessage '터널 설정이 없습니다. 먼저 -Setup -TunnelId <터널 ID>로 실행하세요.' }
$config = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
$client = $config.client
if (-not (Test-Path -LiteralPath $client -PathType Leaf)) { Stop-WithMessage "tunnel-client를 찾지 못했습니다: $client. -Setup을 다시 실행하세요." }

if ($Status) {
    $s = Get-Runtime
    if (-not $s) { Write-Host '연결한 적이 없습니다.'; exit 1 }
    if (-not $s.process_running) { Write-Host '터널이 꺼져 있습니다.'; exit 1 }
    if (Test-Connected $s) { Write-Host '터널이 켜져 있고 OpenAI에 연결돼 있습니다.'; exit 0 }
    Write-Host '터널은 켜져 있지만 OpenAI에 연결되지 않았습니다. 터널 ID, 키 권한(Tunnels Read + Use), 인터넷을 확인하세요.'
    exit 1
}

if ($Stop) {
    $r = Invoke-Client @('runtimes', 'stop', $alias)
    if ($r.Code -ne 0) { Stop-WithMessage "터널을 끄지 못했습니다. $(Hide-Key $r.Text)" }
    Write-Host '터널을 껐습니다.'
    exit 0
}

$s = Get-Runtime
if ($s -and $s.process_running) {
    if (-not (Test-Connected $s)) { Stop-WithMessage '터널이 이미 켜져 있지만 OpenAI에 연결되지 않았습니다. -Stop으로 끈 뒤 다시 켜세요.' }
    Write-Host '터널이 이미 켜져 있고 OpenAI에 연결돼 있습니다. 새로 빌드한 서버를 쓰려면 -Stop 뒤에 다시 켜세요.'
    exit 0
}
if (-not (Test-Path -LiteralPath $serverJs)) { Stop-WithMessage '빌드된 서버가 없습니다. 저장소에서 npm run build를 실행하세요.' }
# tunnel-client는 명령의 역슬래시를 지우고 공백에서 인자를 나눈다.
$serverArg = $serverJs -replace '\\', '/'
if ($serverArg -match '\s') { Stop-WithMessage "저장소 경로에 공백이 있어 터널이 서버를 실행할 수 없습니다: $serverJs. 공백 없는 경로로 옮기세요." }

Add-VaultType
$key = [VocaloidVault]::Read($config.key_name)
if (-not $key) { Stop-WithMessage "자격 증명 관리자에 터널 키가 없습니다: $($config.key_name). -SaveKey로 저장하세요." }
$previousKey = $env:CONTROL_PLANE_API_KEY
$env:CONTROL_PLANE_API_KEY = $key.Trim()
$key = $null
try {
    Write-Host '연결하는 중...'
    $r = Invoke-Client @(
        'runtimes', 'connect', '--alias', $alias, '--profile', $alias, '--profile-dir', (Join-Path $stateDir 'profiles'),
        '--tunnel-id', $config.tunnel_id, '--runtime-api-key', 'env:CONTROL_PLANE_API_KEY',
        '--mcp-command', "node $serverArg", '--json')
} finally {
    # 값이 없던 경우($null) 대입하면 변수가 지워진다.
    $env:CONTROL_PLANE_API_KEY = $previousKey
    $previousKey = $null
}

$s = Get-Runtime
for ($i = 0; $i -lt 30 -and $s -and $s.process_running -and -not (Test-Connected $s); $i++) {
    Start-Sleep -Seconds 2
    $s = Get-Runtime
}
if (-not ($s -and $s.process_running)) {
    Stop-WithMessage "tunnel-client가 시작되지 않았습니다. 아래 출력을 확인하세요.`n$(Hide-Key $r.Text)"
}
if (-not (Test-Connected $s)) {
    $stopped = Invoke-Client @('runtimes', 'stop', $alias)
    if ($stopped.Code -ne 0) { Stop-WithMessage "OpenAI에 연결하지 못했고 터널을 끄지도 못했습니다. -Stop을 다시 실행하거나 작업 관리자에서 tunnel-client(PID $($s.process.pid))를 끄세요.`n$(Hide-Key $stopped.Text)" }
    Stop-WithMessage 'OpenAI에 연결하지 못해 터널을 껐습니다. 터널 ID, 키 권한(Tunnels Read + Use), 인터넷을 확인하세요.'
}
Write-Host '준비됐습니다. ChatGPT에서 쓰는 동안 이 창을 닫지 마세요.' -ForegroundColor Green
while (Get-Process -Id $s.process.pid -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 5 }
Write-Host '터널이 꺼졌습니다.'
