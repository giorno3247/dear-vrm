// VRAM-based game detection: pure decision logic plus the PowerShell
// sampler script the main process runs as a resident child.
//
// The sampler reads the Windows performance counter
//   \GPU Process Memory(*)\Dedicated Usage
// (English counter name; verified readable on a Japanese Windows in the
// interactive user session) every 5 seconds and prints one JSON line per
// sample: { processes: [{ pid, parentPid, name, path, commandLine, bytes }] }
// or { error: "..." } when the counter cannot be read. Keeping one
// resident PowerShell avoids paying its startup cost on every poll.
//
// Decision rule (user decision 2026-12-30): a single non-excluded
// process whose dedicated GPU memory reaches the ON threshold counts as
// a game; it stops counting once every eligible process drops below the
// OFF threshold (hysteresis, so a game hovering near one threshold does
// not flap). Fixed exclusions: Dear VRM itself (own pids), Ollama,
// python running from the Irodori-TTS-Server folder, dwm (the desktop
// compositor, ~1.2GB on a triple-monitor setup), and overlay processes
// (NVIDIA Overlay was seen spiking past the threshold right at a game
// launch). The user can add more exe names in settings.
'use strict';

const GIB = 1024 * 1024 * 1024;

// 'C:\\Games\\Foo.EXE' -> 'foo'; 'foo.exe' -> 'foo'; 'foo' -> 'foo'
function normalizeExeName(name) {
  const base = String(name || '').split(/[\\/]/).pop().trim().toLowerCase();
  return base.replace(/\.exe$/, '');
}

function normalizePathForCompare(p) {
  return String(p || '').replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
}

// True when `candidate` (a file path or a command line) points inside
// the Irodori server folder. Command lines quote paths, so a plain
// substring check on the normalized folder is the practical test.
function isUnderDir(candidate, dir) {
  const d = normalizePathForCompare(dir);
  if (!d) return false;
  const c = normalizePathForCompare(candidate);
  // Match the folder itself or a path under it, but not a sibling
  // folder that merely shares the prefix (…-Server2).
  let idx = c.indexOf(d);
  while (idx >= 0) {
    const next = c[idx + d.length];
    if (next === undefined || next === '\\' || next === ' ' || next === '"' || next === "'") return true;
    idx = c.indexOf(d, idx + 1);
  }
  return false;
}

// Process names (normalized: lower-case, no .exe) that are never a
// game: the desktop compositor and game overlays, which can allocate
// heavily for a moment when a game starts.
const FIXED_EXCLUSIONS = new Set([
  'dwm',
  'nvidia overlay',
  'nvidia share',
  'gamebar',
  'gamebarftserver',
  'xboxgamebarwidgets',
  'gameoverlayui', // Steam overlay
]);

function isExcluded(proc, opts) {
  const name = normalizeExeName(proc.name);
  if (!name) return true;
  if (FIXED_EXCLUSIONS.has(name)) return true;
  if (opts.ownPids && opts.ownPids.has(proc.pid)) return true;
  // The Irodori server Dear VRM launched itself (uv.exe); its python
  // child reports it as parentPid.
  if (opts.launchedIrodoriPid && proc.parentPid === opts.launchedIrodoriPid) return true;
  // Ollama: ollama.exe / ollama app.exe / ollama_llama_server.exe etc.
  if (name.startsWith('ollama') || name === 'llama-server') return true;
  // Irodori's python: exe inside the server folder (venv) or a command
  // line referencing it (uv-managed interpreter living elsewhere).
  if (name.startsWith('python')
      && (isUnderDir(proc.path, opts.irodoriDir)
        || isUnderDir(proc.commandLine, opts.irodoriDir)
        // Server folder not configured: still recognize the server
        // module name on the command line.
        || /irodori/i.test(proc.commandLine || ''))) {
    return true;
  }
  if (opts.exclusions && opts.exclusions.has(name)) return true;
  return false;
}

// processes: sampler output. opts: { onGB, offGB, ownPids,
// launchedIrodoriPid, irodoriDir, exclusions:Set<normalized exe name>,
// wasDetected, previousTriggerName }
// Returns { detected, triggerName, topName, topGB } where top* describe
// the largest eligible process (for logging), detected applies the
// ON/OFF hysteresis against wasDetected.
function evaluateVram(processes, opts) {
  let top = null;
  for (const proc of processes || []) {
    if (!proc || !Number.isFinite(proc.bytes)) continue;
    if (isExcluded(proc, opts)) continue;
    if (!top || proc.bytes > top.bytes) top = proc;
  }
  const topGB = top ? top.bytes / GIB : 0;
  const onGB = Number.isFinite(opts.onGB) ? opts.onGB : 2;
  const offGB = Number.isFinite(opts.offGB) ? opts.offGB : 1;
  let detected = !!opts.wasDetected;
  let triggerName = opts.previousTriggerName || '';
  if (top && topGB >= onGB) {
    detected = true;
    triggerName = String(top.name || '');
  } else if (!top || topGB < offGB) {
    detected = false;
    triggerName = '';
  }
  // Between thresholds: keep the previous state and trigger name.
  return { detected, triggerName, topName: top ? String(top.name || '') : '', topGB };
}

// Sanitize the user-editable exclusion list (array of exe names).
function normalizeExclusions(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const name = String(item || '').trim();
    if (!name || name.length > 260) continue;
    const key = normalizeExeName(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 100) break;
  }
  return out;
}

// Resident sampler. ASCII only on purpose: it is passed via -Command,
// and non-ASCII would risk mojibake through the console code page.
// Candidates below 64MiB are dropped (far under any sane threshold);
// command line / parent pid are only looked up for processes at or
// above 256MiB, which is where exclusion checks actually matter.
const SAMPLER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
  'while ($true) {',
  '  try {',
  "    $samples = (Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage').CounterSamples",
  '    $byPid = @{}',
  '    foreach ($s in $samples) {',
  "      if ($s.InstanceName -match '^pid_(\\d+)_') {",
  '        $id = [int]$Matches[1]',
  '        $byPid[$id] = [double]$byPid[$id] + [double]$s.CookedValue',
  '      }',
  '    }',
  '    $procs = @()',
  '    foreach ($entry in ($byPid.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 32)) {',
  '      if ($entry.Value -lt 67108864) { continue }',
  '      $id = [int]$entry.Key',
  '      $name = \'\'; $path = \'\'; $parent = 0; $cmd = \'\'',
  '      try { $p = Get-Process -Id $id -ErrorAction Stop; $name = $p.ProcessName; try { $path = $p.Path } catch {} } catch {}',
  '      if ($entry.Value -ge 268435456) {',
  '        try {',
  '          $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction Stop',
  '          if ($cim) { $parent = [int]$cim.ParentProcessId; $cmd = [string]$cim.CommandLine; if (-not $path) { $path = [string]$cim.ExecutablePath } }',
  '        } catch {}',
  '      }',
  '      $procs += @{ pid = $id; parentPid = $parent; name = $name; path = $path; commandLine = $cmd; bytes = [double]$entry.Value }',
  '    }',
  '    [Console]::Out.WriteLine((@{ processes = $procs } | ConvertTo-Json -Compress -Depth 4))',
  '  } catch {',
  '    try { [Console]::Out.WriteLine((@{ error = [string]$_.Exception.Message } | ConvertTo-Json -Compress)) } catch {}',
  '    break',
  '  }',
  '  Start-Sleep -Seconds 5',
  '}',
].join('\n');

module.exports = {
  GIB,
  normalizeExeName,
  normalizeExclusions,
  isExcluded,
  evaluateVram,
  SAMPLER_SCRIPT,
};
