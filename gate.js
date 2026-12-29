// agy ignores a crashed hook. The host also requires a single-use permit from it.
let decision = { decision: 'deny', reason: 'sbcode permits only PowerShell and hashline edit.' };
try {
  const { toolCall } = await Bun.stdin.json();
  const response = await fetch(process.env.SBCODE_GATE, {
    method: 'POST',
    body: JSON.stringify(toolCall),
    signal: AbortSignal.timeout(3000),
  });
  if (response.status === 204) decision = { decision: 'allow' };
} finally {
  console.log(JSON.stringify(decision));
}
