$ErrorActionPreference = 'Stop'
$port = 18766
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$listeners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
foreach ($l in $listeners) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)"
  if ($proc.CommandLine -like '*run_cmd_as_node.js*') {
    Stop-Process -Id $proc.ProcessId -Force
    Write-Host "[停止] 旧保活代理 PID $($proc.ProcessId)"
  } else {
    Write-Host "[中止] 端口 $port 被其它进程占用：PID $($proc.ProcessId) $($proc.Name)"
    Write-Host "        $($proc.CommandLine)"
    exit 1
  }
}
if ($listeners.Count -gt 0) { Start-Sleep -Milliseconds 700 }
Start-Process -FilePath "wscript.exe" -ArgumentList @("`"$dir\start_keepalive_hidden.vbs`"") -WindowStyle Hidden
Start-Sleep -Seconds 2
$now = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
if ($now.Count -gt 0) {
  Write-Host "[成功] 保活代理已重新启动，监听 127.0.0.1:$port (PID $($now[0].OwningProcess))"
  Write-Host "       日志：$dir\keepalive-18766.log"
} else {
  Write-Host "[失败] 未监听到 $port，请查看日志：$dir\keepalive-18766.log"
  exit 1
}
