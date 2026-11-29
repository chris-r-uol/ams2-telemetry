# Assetto Corsa Competizione shared-memory bridge.
#
# ACC publishes its telemetry only as Windows shared memory (Local\acpmf_physics,
# Local\acpmf_graphics, Local\acpmf_static). Node can't open that without a native
# module, so the dashboard starts this script instead: it uses .NET, which every
# Windows install has, to copy the pages out and write them to stdout as frames
# (see src/shared/acc/frames.ts), each preceded by its length as a u32.
#
# It only reads. Status lines go to stderr as "ACC-BRIDGE <state> <detail>".
# It exits when the dashboard does.

param(
  [int]$ParentPid = 0,
  [int]$PhysicsBytes = 800,
  [int]$GraphicsBytes = 1588,
  [int]$StaticBytes = 820,
  [int]$IntervalMs = 16
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Core

$Rights = [System.IO.MemoryMappedFiles.MemoryMappedFileRights]::Read
$Access = [System.IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read
$Out = [Console]::OpenStandardOutput()
$Clock = [System.Diagnostics.Stopwatch]::StartNew()
$Ascii = [System.Text.Encoding]::ASCII

$Physics = New-Object byte[] $PhysicsBytes
$Graphics = New-Object byte[] $GraphicsBytes
$Static = New-Object byte[] $StaticBytes
$Check = New-Object byte[] 4
$script:LastState = ''
$script:StaticKey = ''

function Send-State([string]$State, [string]$Detail = '') {
  if ("$State $Detail" -eq $script:LastState) { return }
  $script:LastState = "$State $Detail"
  [Console]::Error.WriteLine("ACC-BRIDGE $State $Detail")
}

function Test-Parent {
  if ($ParentPid -le 0) { return $true }
  return $null -ne (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)
}

function Send-Frame([string]$Magic, [byte[]]$First, [int]$FirstLength, [byte[]]$Second, [int]$SecondLength) {
  $total = 16 + $FirstLength + $SecondLength
  $buffer = New-Object byte[] (4 + $total)
  [BitConverter]::GetBytes([uint32]$total).CopyTo($buffer, 0)
  $Ascii.GetBytes($Magic).CopyTo($buffer, 4)
  [BitConverter]::GetBytes([double]$Clock.Elapsed.TotalMilliseconds).CopyTo($buffer, 8)
  [BitConverter]::GetBytes([uint16]$FirstLength).CopyTo($buffer, 16)
  [BitConverter]::GetBytes([uint16]$SecondLength).CopyTo($buffer, 18)
  [Buffer]::BlockCopy($First, 0, $buffer, 20, $FirstLength)
  if ($SecondLength -gt 0) { [Buffer]::BlockCopy($Second, 0, $buffer, 20 + $FirstLength, $SecondLength) }
  try {
    $Out.Write($buffer, 0, $buffer.Length)
    $Out.Flush()
  } catch {
    # The dashboard has gone.
    exit 0
  }
}

function Open-Page([string]$Name) {
  $map = [System.IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting($Name, $Rights)
  try {
    $view = $map.CreateViewStream(0, 0, $Access)
  } catch {
    $map.Dispose()
    throw
  }
  return @{ Map = $map; View = $view }
}

function Close-Page($Page) {
  if ($null -eq $Page) { return }
  $Page.View.Dispose()
  $Page.Map.Dispose()
}

# Copy a page, reading again if its packet id changed while it was being copied.
function Read-Page($Page, [byte[]]$Buffer, [bool]$HasPacketId) {
  $length = [int][Math]::Min($Buffer.Length, $Page.View.Length)
  for ($try = 0; $try -lt 3; $try++) {
    $Page.View.Position = 0
    $read = $Page.View.Read($Buffer, 0, $length)
    if (-not $HasPacketId) { return $read }
    $Page.View.Position = 0
    $null = $Page.View.Read($Check, 0, 4)
    if ([BitConverter]::ToInt32($Check, 0) -eq [BitConverter]::ToInt32($Buffer, 0)) { return $read }
  }
  return $read
}

function Test-Denied($ErrorRecord) {
  for ($e = $ErrorRecord.Exception; $null -ne $e; $e = $e.InnerException) {
    if ($e -is [System.UnauthorizedAccessException]) { return $true }
  }
  return $false
}

while ($true) {
  if (-not (Test-Parent)) { exit 0 }
  $physicsPage = $null
  $graphicsPage = $null
  $staticPage = $null
  try {
    $physicsPage = Open-Page 'Local\acpmf_physics'
    $graphicsPage = Open-Page 'Local\acpmf_graphics'
    $staticPage = Open-Page 'Local\acpmf_static'
  } catch {
    Close-Page $physicsPage
    Close-Page $graphicsPage
    Close-Page $staticPage
    if (Test-Denied $_) {
      Send-State 'denied' 'ACC is running as administrator: run the dashboard as administrator too.'
    } else {
      Send-State 'waiting' 'ACC is not running.'
    }
    Start-Sleep -Milliseconds 1000
    continue
  }

  Send-State 'connected' 'Reading ACC shared memory.'
  $lastPhysicsId = $null
  $lastGraphicsId = $null
  $lastSent = -1e9
  $lastStatic = -1e9
  $lastChange = $Clock.Elapsed.TotalMilliseconds
  $next = $Clock.Elapsed.TotalMilliseconds
  try {
    while ($true) {
      $now = $Clock.Elapsed.TotalMilliseconds
      if ($now - $lastStatic -ge 1000) {
        $lastStatic = $now
        if (-not (Test-Parent)) { exit 0 }
        $read = Read-Page $staticPage $Static $false
        $key = [Convert]::ToBase64String($Static, 0, $read)
        if ($key -ne $script:StaticKey) {
          $script:StaticKey = $key
          Send-Frame 'ACCS' $Static $read $null 0
        }
      }

      $physicsRead = Read-Page $physicsPage $Physics $true
      $graphicsRead = Read-Page $graphicsPage $Graphics $true
      $physicsId = [BitConverter]::ToInt32($Physics, 0)
      $graphicsId = [BitConverter]::ToInt32($Graphics, 0)
      $changed = ($physicsId -ne $lastPhysicsId) -or ($graphicsId -ne $lastGraphicsId)
      if ($changed) { $lastChange = $now }
      # New data as it arrives, and twice a second regardless so the dashboard knows ACC is there.
      if ($changed -or ($now - $lastSent -ge 500)) {
        Send-Frame 'ACCF' $Physics $physicsRead $Graphics $graphicsRead
        $lastSent = $now
        $lastPhysicsId = $physicsId
        $lastGraphicsId = $graphicsId
      }
      # Nothing has moved for a while (paused, in the menus, or ACC has quit while these
      # handles keep its memory alive): let go and open the pages again to find out.
      if ($now - $lastChange -ge 3000) { break }

      $next += $IntervalMs
      if ($next -lt $now) { $next = $now + $IntervalMs }
      while ($Clock.Elapsed.TotalMilliseconds -lt $next) { [System.Threading.Thread]::Sleep(1) }
    }
  } catch {
    Send-State 'error' $_.Exception.Message
    Start-Sleep -Milliseconds 1000
  } finally {
    Close-Page $physicsPage
    Close-Page $graphicsPage
    Close-Page $staticPage
  }
}
