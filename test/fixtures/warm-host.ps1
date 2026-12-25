# Runs test scripts one after another in one process, for test/helpers/warm-powershell.ts. Every script
# gets a new runspace, so variables, functions and preferences never carry over to the next one.
# Reads one JSON request per line and answers each with one JSON line.
$ErrorActionPreference = "Stop"
$requests = [Console]::In
$answers = [Console]::Out
while ($null -ne ($line = $requests.ReadLine())) {
    $request = ConvertFrom-Json $line -AsHashtable
    $console = [IO.StringWriter]::new()
    $text = [Text.StringBuilder]::new()
    $failure = $null
    $shell = [PowerShell]::Create()
    try {
        [Console]::SetIn([IO.StringReader]::new([string]$request.stdin))
        [Console]::SetOut($console)
        $null = $shell.AddCommand($request.script)
        if ($request.parameters.Count) { $null = $shell.AddParameters($request.parameters) }
        foreach ($value in $shell.Invoke()) { $null = $text.AppendLine([string]$value) }
    } catch {
        $cause = $_.Exception
        while ($cause -is [Management.Automation.MethodInvocationException] -and $cause.InnerException) { $cause = $cause.InnerException }
        $failure = "$($cause.Message)`n$($cause.ErrorRecord.ScriptStackTrace)"
    } finally {
        [Console]::SetOut($answers)
        $shell.Runspace.Dispose()
        $shell.Dispose()
    }
    $errors = @($shell.Streams.Error | ForEach-Object { [string]$_ })
    $answers.WriteLine((ConvertTo-Json -Compress @{ output = $console.ToString() + $text.ToString(); failure = $failure; errors = $errors }))
    $answers.Flush()
}
