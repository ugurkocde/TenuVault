# Runs test scripts one after another in one process, for test/helpers/warm-powershell.ts. Every script
# gets a new runspace, so variables, functions and preferences never carry over to the next one.
# Reads one JSON request per line and answers each with one JSON line.
$ErrorActionPreference = "Stop"
$requests = [Console]::In
$answers = [Console]::Out
while ($null -ne ($line = $requests.ReadLine())) {
    # ConvertFrom-Json parses ISO strings as dates by default and only supports -DateKind from PowerShell 7.5.
    $document = [System.Text.Json.JsonDocument]::Parse($line)
    $request = $document.RootElement
    $console = [IO.StringWriter]::new()
    $text = [Text.StringBuilder]::new()
    $failure = $null
    $shell = [PowerShell]::Create()
    try {
        [Console]::SetIn([IO.StringReader]::new($request.GetProperty('stdin').GetString()))
        [Console]::SetOut($console)
        $null = $shell.AddCommand($request.GetProperty('script').GetString())
        foreach ($parameter in $request.GetProperty('parameters').EnumerateObject()) {
            $json = $parameter.Value
            $value = if ($json.ValueKind -eq 'String') { $json.GetString() } else { $json.GetBoolean() }
            $null = $shell.AddParameter($parameter.Name, $value)
        }
        foreach ($value in $shell.Invoke()) { $null = $text.AppendLine([string]$value) }
    } catch {
        $cause = $_.Exception
        while ($cause -is [Management.Automation.MethodInvocationException] -and $cause.InnerException) { $cause = $cause.InnerException }
        $failure = "$($cause.Message)`n$($cause.ErrorRecord.ScriptStackTrace)"
    } finally {
        [Console]::SetOut($answers)
        $document.Dispose()
        $shell.Runspace.Dispose()
        $shell.Dispose()
    }
    $errors = @($shell.Streams.Error | ForEach-Object { [string]$_ })
    $answers.WriteLine((ConvertTo-Json -Compress @{ output = $console.ToString() + $text.ToString(); failure = $failure; errors = $errors }))
    $answers.Flush()
}
