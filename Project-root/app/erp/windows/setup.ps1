# Sets a Windows computer up to collect copies of its company's data every day.
# Sent by the company's ERP (app/erp/copies.py), which fills in the last line.
& {
    param([string]$Packed)
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'  # its bar makes downloads many times slower
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $given = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Packed)) | ConvertFrom-Json

    try {
        $company = ($given.company -replace '[\\/:*?"<>|\[\]`\x00-\x1f]+', ' ').Trim(' ', '.')
        if (-not $company) { $company = 'Company' }
        $title = "$company copies"
        # Not in Documents: OneDrive often sends that to Microsoft's cloud.
        $folder = Join-Path $env:USERPROFILE $title
        $program = Join-Path $env:LOCALAPPDATA "Company copies\$company $($given.computer)"
        $null = New-Item -ItemType Directory -Force -Path $program, $folder
        Write-Host "Setting up copies of $company's data on this computer..."

        # What needs no code comes first, so that a failure does not use it up.
        Invoke-WebRequest -UseBasicParsing "$($given.address)/copies/collect.ps1" -OutFile "$program\collect.ps1"
        $run = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$program\collect.ps1`""
        $task = @{
            TaskName    = $title
            Description = "Collects a copy of $company's data from its ERP, twice a day."
            Action      = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $run
            Trigger     = (New-ScheduledTaskTrigger -Daily -At '11:00'), (New-ScheduledTaskTrigger -Daily -At '17:00')
            Settings    = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2)
        }
        $null = Register-ScheduledTask @task -Force

        $answer = Invoke-RestMethod -Method Post "$($given.address)/copies/pair" -ContentType 'application/json' -Body (ConvertTo-Json @{ code = $given.code })
        @{
            address = $given.address
            company = $company
            folder  = $folder
            # Only this Windows user can read it back.
            key     = ConvertTo-SecureString $answer.key -AsPlainText -Force | ConvertFrom-SecureString
        } | ConvertTo-Json | Set-Content "$program\settings.json" -Encoding UTF8

        @(
            "Copies of $company's data."
            ''
            'They are saved here by themselves, twice a day, whenever this computer is on'
            'and has internet.'
            ''
            'Data (date).xlsx'
            '    Open it in Excel. Every list in the system is a sheet of its own.'
            ''
            'For restoring'
            '    The complete system. If the server is ever lost, give the newest file in'
            '    this folder to the person who looks after your ERP: everything can be'
            '    brought back from it.'
            ''
            'Keep these files private. They hold everything in the system.'
        ) | Set-Content "$folder\Read me.txt" -Encoding UTF8

        try {
            $desktop = [Environment]::GetFolderPath('Desktop')
            $link = (New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\$title.lnk")
            $link.TargetPath = $folder
            $link.Save()
        } catch {
            Write-Host "(No shortcut on the desktop: $($_.Exception.Message))"
        }

        Write-Host 'Collecting the first copy. This can take a few minutes...'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$program\collect.ps1"
        if ($LASTEXITCODE -ne 0) { throw "The first copy did not arrive. It will be tried again by itself. What went wrong is in $program\log.txt" }
        Write-Host "Done. The copies are in: $folder" -ForegroundColor Green
        Invoke-Item $folder
    } catch {
        Write-Host "It did not work: $($_.Exception.Message)" -ForegroundColor Red
    }
} '@@GIVEN@@'
