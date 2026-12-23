'use strict';
// claude -p 를 실행하는 유일한 곳. 규칙은 CLAUDE.md의 "AI 호출"을 따른다.
// (../ax-finder/lib/ai.js 에서 실행, 결과 해석, 시간 제한 부분만 가져왔다)

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONFIG = { model: 'sonnet', effort: 'low', command: 'claude', timeoutMs: 60000 };

// claude 에 넘길 인자. 셸을 쓰지 않으므로 빈 문자열("")도 그대로 전달된다.
function buildArgs({ systemPrompt, schema }) {
  return [
    '-p',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(schema),
    '--no-session-persistence',
    '--system-prompt', systemPrompt,
    '--tools', '',
    '--model', CONFIG.model,
    '--effort', CONFIG.effort,
    '--safe-mode',
    '--strict-mcp-config',
  ];
}

// claude 의 출력을 해석한다. is_error 를 먼저 보고 structured_output 을 쓴다.
function parseResult(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: 'AI 응답이 JSON 형식이 아닙니다' };
  }
  if (Array.isArray(data)) data = data.find((item) => item && item.type === 'result');
  if (!data || typeof data !== 'object') return { ok: false, reason: 'AI 응답에 결과가 없습니다' };
  if (data.is_error) return { ok: false, reason: 'AI가 오류를 돌려주었습니다' };
  if (data.structured_output === undefined || data.structured_output === null || typeof data.structured_output !== 'object') {
    return { ok: false, reason: 'AI 응답이 정해 준 형식이 아닙니다' };
  }
  return { ok: true, output: data.structured_output };
}

// 실제로 claude 를 실행한다. 프롬프트는 표준 입력으로 보낸다. 시간이 넘으면 끈다.
function runClaude({ args, prompt, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(CONFIG.command, args, { cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let timedOut = false;
    let finished = false;

    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ stdout, timedOut, ...result });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.resume();
    child.on('error', () => finish({ code: null, spawnError: true }));
    child.on('close', (code) => finish({ code }));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

// AI에게 한 번 묻는다. 오류를 던지지 않고 { ok, output | reason, ms } 를 돌려준다.
// deps.run 은 시험에서 실행기를 바꿔 끼우는 용도다.
async function ask({ systemPrompt, prompt, schema, timeoutMs = CONFIG.timeoutMs }, deps = {}) {
  const run = deps.run || runClaude;
  const started = Date.now();
  // 이 프로젝트의 파일(CLAUDE.md, 재생 자료의 정답)이 보이지 않게 새 빈 폴더에서 실행한다.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-'));
  let result;
  try {
    const raw = await run({ args: buildArgs({ systemPrompt, schema }), prompt, cwd, timeoutMs });
    if (raw.spawnError) result = { ok: false, reason: 'claude 를 실행하지 못했습니다' };
    else if (raw.timedOut) result = { ok: false, reason: 'AI가 시간 안에 답하지 않았습니다' };
    else result = parseResult(raw.stdout);
  } catch {
    result = { ok: false, reason: 'claude 를 실행하지 못했습니다' };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  return { ...result, ms: Date.now() - started };
}

module.exports = { CONFIG, buildArgs, parseResult, ask };
