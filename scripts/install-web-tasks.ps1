# 웹·폰용 HTTP 서버와 Cloudflare 터널을 로그온할 때 자동 실행되게 등록하고 바로 시작한다. 관리자 권한은 필요 없다.
#   .\scripts\install-web-tasks.ps1           HTTP 서버만 (주소가 아직 열리지 않는다)
#   .\scripts\install-web-tasks.ps1 -Tunnel   HTTP 서버 + 터널 (Access 애플리케이션을 만든 뒤)
#   .\scripts\install-web-tasks.ps1 -Remove   둘 다 멈추고 등록을 지운다
param([switch]$Tunnel, [switch]$Remove)
$ErrorActionPreference = 'Stop'
$serverTask = 'Vocaloid Company MCP'
$tunnelTask = 'Vocaloid Company Tunnel'

$root = Split-Path $PSScriptRoot -Parent
$stateDir = Join-Path $env:USERPROFILE '.vocaloid-company'
$serverJs = Join-Path $root 'dist\http-main.js'
$httpConfig = Join-Path $stateDir 'http.json'
$tunnelConfig = Join-Path $stateDir 'cloudflared.yml'

# conhost가 끝나도 그 안의 프로그램은 남을 수 있다(실측). 이 서버와 이 터널의 프로세스만 명령줄로 찾아 함께 끈다.
# conhost는 넘겨받은 경로의 따옴표를 떼기도 하므로 따옴표 없이 찾는다.
function Stop-WebTask($name, $exe, $path) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $name }
    Get-CimInstance Win32_Process -Filter "Name = '$exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($path) } |
        ForEach-Object {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
            Wait-Process -Id $_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
        }
}

if ($Remove) {
    Stop-WebTask $tunnelTask 'cloudflared.exe' $tunnelConfig
    Stop-WebTask $serverTask 'node.exe' $serverJs
    foreach ($name in $tunnelTask, $serverTask) {
        if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $name -Confirm:$false
            Write-Host "멈추고 지웠습니다: $name"
        }
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $serverJs)) { throw '빌드된 서버가 없습니다. 저장소에서 npm run build를 실행하세요.' }
if (-not (Test-Path -LiteralPath $httpConfig)) { throw "설정 파일이 없습니다: $httpConfig. README의 '웹과 폰에서 쓰기'를 보고 만드세요." }
if ($Tunnel -and -not (Test-Path -LiteralPath $tunnelConfig)) { throw "터널 설정이 없습니다: $tunnelConfig. README의 '웹과 폰에서 쓰기'를 보고 만드세요." }

$user = "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

function Register-HiddenTask($name, $arguments) {
    # 프로세스가 죽었으면 5분 안에 다시 시작한다. 이미 돌고 있으면 무시된다.
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $user
    $repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5)
    $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless $arguments" -WorkingDirectory $root
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $logon, $repeat -Settings $settings `
        -Principal $principal -Force | Out-Null
    Start-ScheduledTask -TaskName $name
    Write-Host "등록하고 시작했습니다: $name"
}

# 다시 실행하면 새로 빌드한 서버로 바뀌도록 돌던 것을 먼저 끈다.
Stop-WebTask $serverTask 'node.exe' $serverJs
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
Register-HiddenTask $serverTask "`"$node`" `"$serverJs`""
if ($Tunnel) {
    Stop-WebTask $tunnelTask 'cloudflared.exe' $tunnelConfig
    $cloudflared = (Get-Command cloudflared -CommandType Application | Select-Object -First 1).Source
    Register-HiddenTask $tunnelTask "`"$cloudflared`" tunnel --config `"$tunnelConfig`" run"
}
