using namespace System.Management.Automation.Language
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$PSStyle.OutputRendering = 'PlainText'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

# Presentation only. A simple literal Get-Content can carry edit anchors. All
# other commands run as supplied, under exactly the same OS filesystem policy.
function Get-Snapshot([ScriptBlockAst]$ast) {
    if ($ast.EndBlock.Statements.Count -ne 1 -or $ast.EndBlock.Unnamed -ne $true -or
        $ast.ParamBlock -or $ast.UsingStatements.Count -or $ast.EndBlock.Traps.Count) { return }
    $pipe = $ast.EndBlock.Statements[0]
    if ($pipe -isnot [PipelineAst] -or $pipe.Background -or $pipe.PipelineElements.Count -gt 2) { return }
    $options = @{}
    for ($n = 0; $n -lt $pipe.PipelineElements.Count; $n++) {
        $cmd = $pipe.PipelineElements[$n]
        if ($cmd -isnot [CommandAst] -or $cmd.Redirections.Count -or $cmd.InvocationOperator -ne 'Unknown') { return }
        if ($n -eq 0) {
            if ($cmd.GetCommandName() -ne 'Get-Content') { return }
            $keys = 'LiteralPath','Path','Tail','TotalCount'
        } else {
            if ($cmd.GetCommandName() -ne 'Select-Object') { return }
            $keys = 'Skip','First'
        }
        $tokens = $cmd.CommandElements
        for ($i = 1; $i -lt $tokens.Count; $i++) {
            $key = 'Path'
            if ($tokens[$i] -is [CommandParameterAst]) {
                $key = $tokens[$i].ParameterName
                if ($key -notin $keys -or $tokens[$i].Argument) { return }
                if ($key -eq 'LiteralPath') { $key = 'Path' }
                $i++
            } elseif ($n -ne 0) { return }
            $token = $tokens[$i]
            if ($options.ContainsKey($key) -or $token -isnot [ConstantExpressionAst]) { return }
            if ($key -eq 'Path') { $options.Path = [string]$token.Value }
            elseif ([string]$token.Value -match '^\d{1,7}$') { $options[$key] = [int]$token.Value }
            else { return }
        }
    }
    if (!$options.Path -or ($null -ne $options.Tail -and $null -ne $options.TotalCount)) { return }
    $rel = $options.Path -replace '^\./',''
    if ($rel -match '(^|/)\.|[\x00-\x1f\\:*?"<>|#\[\]]|^/') { return }
    $item = Get-Item -LiteralPath $rel
    if ($item.PSIsContainer -or $item.Length -gt 1048576 -or $item.LinkType) { return }
    $data = Get-Content -LiteralPath $rel -Raw -AsByteStream
    $bytes = [Convert]::ToBase64String($data ?? [byte[]]::new(0))
    return @{path=$rel; bytes=$bytes; skip=($options.Skip ?? 0); take=($options.First ?? 200); total=$options.TotalCount; tail=$options.Tail}
}

try {
    $script = [ScriptBlock]::Create([Console]::In.ReadToEnd())
    $page = Get-Snapshot $script.Ast
    if ($page) {
        [Console]::Write("`u{001e}sbcode:" + (ConvertTo-Json -InputObject $page -Compress))
    } else {
        & $script
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
    }
} catch {
    [Console]::Error.WriteLine($_.ToString())
    exit 1
}
