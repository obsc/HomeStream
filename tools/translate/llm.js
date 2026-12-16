'use strict';
// The local model (llama.cpp's llama-server with Qwen2.5, see run.js) for the translating and checking tools, on port
// 8431. One model at a time. Each tool starts it when it needs it (idle() below) and it is unloaded, freeing its RAM and
// graphics memory, while something plays or the PC runs short of memory (Kong, Dec 8 2026: "my memory is maxed").
//
//   node tools/translate/llm.js --serve [--model 14b]   run it on its own until stopped
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const PORT = 8431;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..', '..');
const LLAMA = 'C:\\HomeStreamModels\\llama\\llama-server.exe'; // llama.cpp build 13070, a copy of ./llama on the C: SSD (see MODELS)
const LLAMA_NEW = path.join(__dirname, 'llama-b13083', 'llama-server.exe'); // build 13083 (Dec 8 2026), needed for Qwen4
// HS_PLAYED_BEFORE (ms since 1970): playback logged before then is over (Kong said he stopped: "Just start the repair").
const over = Number(process.env.HS_PLAYED_BEFORE) || 0;
// play.log goes quiet during smooth playback (15 minutes on Dec 13 2026); the players save their position every 10 s
// while they play, so 90 quiet seconds mean nothing is playing (Kong, Dec 13: only wait while something really plays).
const PLAY_LOG = path.join(ROOT, 'data', 'play.log');
const PLAY_FILES = ['progress.json', path.join('remote', 'progress.json')].map((n) => path.join(ROOT, 'data', n));
/** Something in play.log in the last 90 s other than the TV app being opened (its start-up and home screen are logged too). */
function logged() {
  const since = Math.max(Date.now() - 90e3, over);
  try {
    const size = fs.statSync(PLAY_LOG).size; const fd = fs.openSync(PLAY_LOG, 'r'); const b = Buffer.alloc(Math.min(size, 64 * 1024));
    try { fs.readSync(fd, b, 0, b.length, size - b.length); } finally { fs.closeSync(fd); }
    return b.toString('utf8').split('\n').some((l) => Date.parse(l.split(' ')[0]) > since && !/"event":"(boot-|tv-start|home-shown)/.test(l));
  } catch { return false; }
}
const playing = () => logged() || PLAY_FILES.some((p) => { try { const m = fs.statSync(p).mtimeMs; return m > over && Date.now() - m < 90e3; } catch { return false; } }) || gaming();
// A Steam game counts as playing too: it needs the graphics card. (Games from elsewhere aren't noticed.)
let game = { at: 0, on: false };
function gaming() {
  if (Date.now() - game.at > 15e3) {
    let on = false;
    try { on = !/0x0\s*$/.test(execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'RunningAppID'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { /* no Steam */ }
    game = { at: Date.now(), on };
  }
  return game.on;
}
const MIN_FREE = 6 * 2 ** 30; // the PC keeps at least this much RAM free while a tool runs
const short = () => os.freemem() < MIN_FREE;
// Dec 13 2026: the graphics driver reset and Kong's monitor went black while a model held 11.5 of the card's 12 GB. Most of
// that day's driver errors came within 2 s of the model being force-closed, and it was reloaded over and over with RAM
// short. So: the card keeps 2 GB free for the desktop, RAM is watched from the first second, the model is asked to close
// (Ctrl+C) and only force-closed when it doesn't, and it stays unloaded for a minute before it is loaded again.
const CARD_FREE = 2048; // MB of graphics memory left free when the model loads
const CARD_LOW = 1024; // unloaded when something else leaves less than this
const LOAD_RAM = 3 * 2 ** 30; // RAM the 14B needs on top of MIN_FREE: the layers that don't go on the card, and loading
const REST = 60e3;
// While Kong sleeps (Dec 14 2026: "a bit more aggressive overnight with how much memory you use"): HS_NIGHT_UNTIL=<date>
// keeps 1 GB of the card free instead of 2 and answers three requests at once. Over at that time, or for good as soon as
// something plays; a model loaded this way is then unloaded and loaded again with the normal reserve.
const NIGHT_UNTIL = Date.parse(process.env.HS_NIGHT_UNTIL || '') || 0;
let nightOver = false; let loadedAtNight = false;
const night = () => !nightOver && Date.now() < NIGHT_UNTIL;
const roomToLoad = () => os.freemem() > MIN_FREE + LOAD_RAM;
function cardFree() {
  try { return Number(execFileSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true, timeout: 10e3 }).trim().split('\n')[0]) || 0; } catch { return 0; }
}
/** How many of the 14B's 49 layers fit while CARD_FREE stays free (167 MB each with their cache, 890 MB besides: measured with 34 and 38 layers). */
const layersFor = (freeMB) => Math.max(0, Math.min(49, Math.floor((freeMB - (night() ? 1024 + 320 : CARD_FREE) - 890) / 167)));

// The models on this PC. Qwen2.5-14B: Dec 8 2026, wrong on 5 of 120 hand-checked lines where the 7B (deleted Dec 9) was
// wrong on 17. Qwen4-35B-A3B (tried and deleted Dec 9: its 11.5 GB lookup table filled the RAM while translating, free RAM
// fell to 1.9 GB). Qwen3.6-35B-A3B (4-bit, bartowski) on the C: SSD: part on the graphics card, the rest in RAM.
const MODELS = {
  // A copy on the C: SSD: from the E: drive, loading took minutes (and closing hung) while torrents were being checked (Dec 13 2026).
  '14b': 'C:\\HomeStreamModels\\qwen2.5-14b\\qwen2.5-14b-instruct-q4_k_m-00001-of-00003.gguf',
  'qwen3.6': 'C:\\HomeStreamModels\\qwen3.6\\Qwen_Qwen3.6-35B-A3B-IQ4_XS.gguf',
  // Downloaded again Dec 13 2026 (tools/translate/get-qwen4.js): the second file is the lookup table, now read from the SSD as needed.
  qwen4: 'C:\\HomeStreamModels\\qwen4\\Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf',
};
const isQwen4 = (m) => /Qwen4/i.test(m); const isBig = (m) => /Qwen(3\.6|4)/i.test(m);
const DEFAULT = '14b';
const modelArg = (argv) => MODELS[argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : DEFAULT] || MODELS[DEFAULT];
// 14B: as many layers on the card as leave 2 GB of it free, no memory map (it held 10 GB of RAM that way). Qwen3.6: the experts of the first CPU_MOE layers in RAM (no
// memory map, so RAM use is fixed, not growing), the rest on the card; thinking off. With Qwen4 on this card, too few in RAM filled
// the card and it slowed to 2-8 words/s; letting llama.cpp pick (--fit) put it all in RAM.
// Measured Dec 9: 22 -> 52 words/s, 11.3 of 12.3 GB on the card, 8.1 GB RAM free; 24 -> 49/s, 10.6 GB, 7.4 GB free.
const CPU_MOE = process.env.HS_CPU_MOE || '22';
// 14B: two requests at once, 3072 tokens each; the 8-bit cache keeps that smaller than one 4096 slot was.
const argsFor = (model, layers) => isQwen4(model)
  ? ['-ngl', '99', '--n-cpu-moe', CPU_MOE, '--load-mode', 'mmap', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU', '--no-repack', '--fit', 'off', '--reasoning', 'off']
  : isBig(model)
  ? ['-ngl', '99', '--n-cpu-moe', CPU_MOE, '--load-mode', 'none', '--no-repack', '--fit', 'off', '--reasoning', 'off']
  : ['-ngl', String(layers), '-t', process.env.HS_THREADS || '8', '--load-mode', 'none', '-fa', 'on', '-ctk', 'q8_0', '-ctv', 'q8_0', '-ub', '256'];
// llama-server also keeps old prompts in RAM, up to 8 GB by default: free RAM fell from 13.5 to 6 GB in 9 minutes (Dec 13 2026).
const slotsFor = (model) => (isBig(model) ? ['-c', '4096', '-np', '1'] : night() ? ['-c', '9216', '-np', '3'] : ['-c', '6144', '-np', '2']);

const health = async () => { try { return (await fetch(`http://127.0.0.1:${PORT}/health`)).ok; } catch { return false; } };
let child = null;
/** Start the model unless one is already answering. All layers on the graphics card; --load-mode none (no memory map) so the weights aren't
 *  also kept in RAM (the 14B held 10 GB of RAM that way); 4096 tokens of context, which keeps the 14B inside 12 GB. */
// Several batches can ask at once (translateTexts runs them in parallel): they share one start, not one server each
// (a second server on the same port exits at once, which failed the first one's start).
let starting = null; let startedAt = 0; let watch = null; let stoppedAt = 0; let cardAt = 0; let ramStops = [];
function startModel(model) {
  if (!starting) starting = launch(model).finally(() => { starting = null; });
  return starting;
}
async function launch(model) {
  if (await health()) return;
  for (let i = 0; child && i < 60; i++) { if (await health()) return; await sleep(1000); } // loaded, only too busy to answer in time (three requests at once)
  // The 35B models leave too little RAM and graphics memory on this PC (Dec 13 2026).
  if (isBig(model) && process.env.HS_ALLOW_BIG !== '1') throw new Error('this model is too big for this PC (tools/translate/llm.js)');
  loadedAtNight = night(); const layers = layersFor(cardFree());
  if (!isBig(model) && layers < 20) throw new Error('translation model stopped while starting: too little graphics memory free');
  const exe = isBig(model) ? LLAMA_NEW : LLAMA;
  const c = child = spawn(exe, ['-m', model, ...argsFor(model, layers), ...slotsFor(model), '--port', String(PORT), '--host', '127.0.0.1', '--cache-ram', '0'],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], cwd: path.dirname(exe) }); // a pipe, not a file: only then does it get a console of its own, which closeGently needs
  c.stderr.pipe(fs.createWriteStream(path.join(ROOT, 'data', 'llama-server.log')));
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* */ }
  child.on('exit', (code, sig) => { console.error(`[llm] model server exited (code ${code}, ${sig || 'no signal'})`); if (child === c) child = null; });
  // Unloaded within seconds of something starting to play, in the middle of a batch too (the batch is asked again later).
  if (!watch) { watch = setInterval(() => { stopOnDriverError(); stopIfAsked(); const why = child && whyStop(); if (why) { console.error(`[llm] unloading: ${why}`); stopModel(); } }, 5000); watch.unref(); }
  child.unref(); // a finished tool exits (and its exit handler unloads the model) instead of waiting on the server
  for (let i = 0; i < 300; i++) { if (await health()) { startedAt = Date.now(); return; } if (child !== c) throw new Error('translation model stopped while starting'); await sleep(1000); }
  throw new Error('translation model did not start');
}
/** A graphics driver error Windows logged since this tool started ('' if none). One is enough to stop for good: on Dec 13
 *  2026 a row of them ended in a black monitor. */
const began = Date.now(); let driverAt = 0;
function driverError() {
  if (Date.now() - driverAt < 15e3) return ''; driverAt = Date.now();
  const q = `*[System[Provider[@Name='nvlddmkm' or @Name='Display'] and TimeCreated[timediff(@SystemTime) <= ${Date.now() - began}]]]`;
  try { return execFileSync('wevtutil', ['qe', 'System', `/q:${q}`, '/c:1', '/rd:true', '/f:text'], { encoding: 'utf8', windowsHide: true, timeout: 10e3 }).trim().split('\n').filter((l) => /Date:|Event ID:/.test(l)).map((l) => l.trim()).join(', '); } catch { return ''; }
}
function stopOnDriverError() {
  const e = driverError(); if (!e) return;
  console.error(`[llm] STOPPED: Windows logged a graphics driver error (${e})`); fs.appendFileSync(path.join(ROOT, 'data', 'translate.log'), `${new Date().toISOString()} [llm] STOPPED: graphics driver error (${e})\n`);
  stopModel(); process.exit(4);
}
/** Ending the tool from outside force-closes the model with it, which gave a driver error on Dec 14 2026. So stop it with
 *  `node tools/translate/llm.js --stop`: the tool sees this file within 5-10 s, closes the model gently and ends. */
const STOP = path.join(ROOT, 'data', 'translate-stop');
const asked = () => { try { return fs.statSync(STOP).mtimeMs >= began; } catch { return false; } };
function stopIfAsked() {
  if (!asked()) return;
  console.error('[llm] stopped as asked'); stopModel(); process.exit(0);
}
async function askToStop() {
  fs.writeFileSync(STOP, ''); const t = Date.now();
  do await sleep(2000); while (await health() && Date.now() - t < 60e3);
  await sleep(12e3); fs.rmSync(STOP, { force: true }); // long enough for a tool that only waits, too
  console.log(await health() ? 'the model is still loaded' : 'stopped'); process.exitCode = await health() ? 1 : 0;
}
/** Why a loaded model has to go right now, or ''. RAM counts from the first second, also while it is loading. */
function whyStop() {
  if (playing()) { nightOver = true; return 'something is playing'; }
  if (loadedAtNight && !night()) return 'the night setting is over';
  if (short()) {
    if (!(Date.now() - ramStops[ramStops.length - 1] < 30e3)) ramStops = [...ramStops.filter((x) => Date.now() - x < 3600e3), Date.now()];
    return `only ${(os.freemem() / 2 ** 30).toFixed(1)} GB RAM free`;
  }
  if (Date.now() - cardAt > 30e3) { cardAt = Date.now(); const mb = cardFree(); if (mb && mb < (night() ? 600 : CARD_LOW)) return `only ${mb} MB of graphics memory free`; }
  return '';
}
/** Close programs as Ctrl+C would, so they finish what the card is doing; force-close only what is left after 20 s.
 *  Ctrl+C reaches every program on a console, so it is only sent where the program is alone on it (with its own children and this PowerShell).
 *  `which`: a PowerShell expression giving their process ids. */
function closeGently(which) {
  const ps = `$ids = @(${which}); if ($ids.Count) {
Add-Type -Namespace HS -Name Con -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool FreeConsole(); [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint p); [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add); [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g); [DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] l, uint n);'
function Get-Others($i) { $l = New-Object uint32[] 64; $n = [HS.Con]::GetConsoleProcessList($l, 64); $own = @($PID, $i) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$i" | ForEach-Object { $_.ProcessId }); @($l | Select-Object -First $n | Where-Object { $own -notcontains $_ }).Count }
foreach ($i in $ids) { [void][HS.Con]::FreeConsole(); if ([HS.Con]::AttachConsole([uint32]$i) -and -not (Get-Others $i)) { [void][HS.Con]::SetConsoleCtrlHandler([IntPtr]::Zero, $true); [void][HS.Con]::GenerateConsoleCtrlEvent(0, 0) } }
Wait-Process -Id $ids -Timeout 20 -ErrorAction SilentlyContinue
Get-Process -Id $ids -ErrorAction SilentlyContinue | Stop-Process -Force }`;
  try { execFileSync('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true, timeout: 60e3 }); } catch { /* none running */ }
}
/** Unload the model, whichever of our tools started it (only llama-server.exe from this folder or its copy on C:). */
function stopModel() {
  if (process.env.HS_LLM_DEBUG) console.error(new Error('[llm] stopModel called').stack);
  child = null; stoppedAt = Date.now();
  closeGently(`Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" | Where-Object { $_.ExecutablePath -like '${path.join(__dirname, 'llama')}*\\llama-server.exe' -or $_.ExecutablePath -eq '${LLAMA}' } | ForEach-Object { $_.ProcessId }`);
  stoppedAt = Date.now(); // the rest counts from when it is gone
}
process.on('exit', () => { if (child) closeGently(String(child.pid)); });
/** Wait while something plays or memory is short, with the model unloaded; then make sure it is loaded. */
async function idle(model) {
  if (starting) await starting.catch(() => {});
  const loaded = !!child || await health();
  const why = loaded ? whyStop() : playing() || !roomToLoad() ? 'waiting' : '';
  if (why) {
    if (loaded) { console.error(`[llm] ${process.pid} unloading the model (${Math.round((Date.now() - startedAt) / 1000)} s since up): ${why}`); stopModel(); }
    while (playing() || !roomToLoad()) { stopIfAsked(); await sleep(10e3); }
  }
  // Loading it again and again doesn't help when the PC needs its RAM: the tool stops, and goes on from here next time.
  if (ramStops.length >= 3) { console.error('[llm] RAM ran short three times within an hour: stopping. Run this again when the PC is less busy.'); process.exit(3); }
  if (!child) while (Date.now() - stoppedAt < REST) await sleep(5e3);
  const from = Date.now();
  try { await startModel(model); } catch (e) { if (stoppedAt < from) throw e; return idle(model); } // unloaded by us while it was loading: wait, then load again
  return undefined;
}

async function chat(messages, maxTokens = 400, temperature = 0.1) {
  const model = modelArg(process.argv);
  for (let tries = 0; ; tries++) {
    await idle(model);
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages, temperature, max_tokens: maxTokens, cache_prompt: true }),
      });
      if (r.ok) return (await r.json()).choices[0].message.content;
      if (r.status < 500 && r.status !== 429) throw new Error(`model answered HTTP ${r.status}`);
    } catch (e) { if (/HTTP 4/.test(e.message)) throw e; }
    if (tries > 240) throw new Error('model not answering for 2 hours');
    await sleep(30e3);
  }
}

/** Run the model on its own (pausing as above) until this is stopped: --serve [--model 14b] */
async function serve() {
  const model = modelArg(process.argv);
  console.log(`serving ${path.basename(model)} on port ${PORT}`);
  for (;;) { await idle(model); await sleep(30e3); }
}

if (require.main === module && process.argv.includes('--serve')) serve();
if (require.main === module && process.argv.includes('--stop')) askToStop();
module.exports = { asked, driverError, LANES: NIGHT_UNTIL > Date.now() ? 3 : 2, closeGently, layersFor, chat, playing, sleep, idle, startModel, stopModel, PORT, MODELS, modelArg };
