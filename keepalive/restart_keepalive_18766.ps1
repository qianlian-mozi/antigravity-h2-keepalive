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
# Launch via WMI Win32_Process.Create so the new process is parented by WmiPrvSE, not by the
# caller. If this script is invoked from an AI agent/IDE session (e.g. T3 Code), closing that
# session and cleaning up its process tree will then no longer kill the keepalive proxy.
# Note: launch cmd directly via WMI (not wscript) -- WScript.Shell.Run returns "Access denied"
# inside a WMI-created process context.
$launchCmd = "`"$env:SystemRoot\System32\cmd.exe`" /c `"`"$dir\start_keepalive_18766.cmd`"`""
$wmi = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $launchCmd }
if ($wmi.ReturnValue -ne 0) {
  Write-Host "[失败] WMI 启动保活代理返回 $($wmi.ReturnValue)（可能权限不足）"
  exit 1
}
Write-Host "[启动] 已脱离调用进程树拉起保活代理（WMI，cmd PID $($wmi.ProcessId)）"
Start-Sleep -Seconds 2
$now = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
if ($now.Count -gt 0) {
  Write-Host "[成功] 保活代理已重新启动，监听 127.0.0.1:$port (PID $($now[0].OwningProcess))"
  Write-Host "       日志：$dir\keepalive-18766.log"
} else {
  Write-Host "[失败] 未监听到 $port，请查看日志：$dir\keepalive-18766.log"
  exit 1
}
