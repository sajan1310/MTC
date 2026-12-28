# Collects the newest copy of the company's data. Run by the scheduled task that
# setup.ps1 made; safe to run by hand at any time.
#
#   1. asks the ERP for its newest backup, and downloads it if it is not here
#   2. the same data as an Excel file
#   3. checks both, and only then gives them their names
#   4. keeps the 30 newest of each, and the last of every month for good. Nothing
#      is ever deleted here because the server no longer has it.
#   5. tells the ERP, which mails its keeper when it has not heard for four days
#   6. shows a notice on this computer when the newest copy is that old

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # its bar makes downloads many times slower
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Keep = 30
$LateAfterDays = 4
$LogFile = Join-Path $PSScriptRoot 'log.txt'

function Write-Log([string]$Message) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    Write-Host $line
}

function Show-Notice([string]$Title, [string]$Text) {
    try {
        $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
        $texts = $xml.GetElementsByTagName('text')
        $null = $texts.Item(0).AppendChild($xml.CreateTextNode($Title))
        $null = $texts.Item(1).AppendChild($xml.CreateTextNode($Text))
        $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
    } catch {
        Write-Log "  (could not show a notice: $($_.Exception.Message))"
    }
}

# Downloads to $Path, which only ever holds a checked file.
function Save-Checked([string]$From, [string]$Path, [string]$Checksum) {
    $part = "$Path.part"
    try {
        $answer = Invoke-WebRequest -UseBasicParsing "$($Settings.address)$From" -Headers $Headers -OutFile $part -PassThru
        if (-not $Checksum) { $Checksum = @($answer.Headers['X-Checksum'])[0] }
        if ((Get-FileHash $part -Algorithm SHA256).Hash -ne $Checksum) { throw "$From arrived damaged." }
        Move-Item $part $Path -Force
    } finally {
        Remove-Item $part -ErrorAction SilentlyContinue
    }
    Write-Log ('  collected {0} ({1:N1} MB, checked)' -f (Split-Path $Path -Leaf), ((Get-Item $Path).Length / 1MB))
}

# The names begin with the date, or have it at the same place, so they sort by it.
function Remove-Old([string]$Pattern, [string]$Month) {
    $files = @(Get-ChildItem $Pattern -File | Sort-Object Name -Descending)
    $lastOfMonth = $files | Group-Object { $_.Name -replace $Month, '$1' } | ForEach-Object { $_.Group[0].Name }
    $files | Select-Object -Skip $Keep | Where-Object { $lastOfMonth -notcontains $_.Name } | Remove-Item
}

$Settings = Get-Content (Join-Path $PSScriptRoot 'settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Folder = $Settings.folder
$Dumps = Join-Path $Folder 'For restoring'
$null = New-Item -ItemType Directory -Force -Path $Dumps
$why = ''
try {
    $key = [Net.NetworkCredential]::new('', (ConvertTo-SecureString $Settings.key)).Password
    $Headers = @{ Authorization = "Bearer $key" }

    $newest = Invoke-RestMethod "$($Settings.address)/copies/newest" -Headers $Headers
    if ($newest.name -notmatch '^mtc_(\d{4})(\d\d)(\d\d)_\d{6}\.dump$') { throw 'The ERP gave an answer that makes no sense.' }
    $day = "$($Matches[1])-$($Matches[2])-$($Matches[3])"

    $dump = Join-Path $Dumps $newest.name
    if (-not (Test-Path $dump)) { Save-Checked "/copies/file/$($newest.name)" $dump $newest.sha256 }
    $book = Join-Path $Folder "Data $day.xlsx"
    if (-not (Test-Path $book)) { Save-Checked '/copies/workbook' $book }

    Remove-Old (Join-Path $Dumps 'mtc_*.dump') '^mtc_(\d{6}).*$'
    Remove-Old (Join-Path $Folder 'Data *.xlsx') '^Data (\d{4}-\d\d).*$'

    $null = Invoke-RestMethod -Method Post "$($Settings.address)/copies/done" -Headers $Headers -ContentType 'application/json' -Body (ConvertTo-Json @{ name = $newest.name })
    Write-Log "OK: $($newest.name) is here"
} catch {
    $why = $_.Exception.Message
    Write-Log "FAILED: $why"
}

$last = Get-ChildItem (Join-Path $Dumps 'mtc_*.dump') -File | Sort-Object Name -Descending | Select-Object -First 1
if ($last -and $last.LastWriteTime -lt (Get-Date).AddDays(-$LateAfterDays)) {
    Show-Notice "$($Settings.company): the copies are out of date" "The newest copy on this computer is from $($last.LastWriteTime.ToString('d MMMM')). $why"
}

$lines = @(Get-Content $LogFile -ErrorAction SilentlyContinue)
if ($lines.Count -gt 2000) { $lines | Select-Object -Last 1000 | Set-Content $LogFile -Encoding UTF8 }

if ($why) { exit 1 }
exit 0
