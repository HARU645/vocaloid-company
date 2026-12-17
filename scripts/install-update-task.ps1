# 일꾼 CLI(agy, codex, claude)를 하루 한 번 업데이트하는 작업을 등록한다. 관리자 권한은 필요 없다.
#   .\scripts\install-update-task.ps1           매일 06:00. PC가 꺼져 있었으면 켠 뒤에 돈다
#   .\scripts\install-update-task.ps1 -Remove   등록을 지운다
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$task = 'Vocaloid Company CLI Update'

if ($Remove) {
    if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $task -Confirm:$false
        Write-Host "지웠습니다: $task"
    }
    exit 0
}

$root = Split-Path $PSScriptRoot -Parent
$script = Join-Path $root 'dist\update-main.js'
if (-not (Test-Path -LiteralPath $script)) { throw '빌드된 프로그램이 없습니다. 저장소에서 npm run build를 실행하세요.' }

$user = "$env:USERDOMAIN\$env:USERNAME"
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$node`" `"$script`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Daily -At '06:00'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -RunOnlyIfNetworkAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 3)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Host "등록했습니다: $task (매일 06:00)"
