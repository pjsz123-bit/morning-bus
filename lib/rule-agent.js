'use strict';
// 거절이 쌓였을 때 "이런 규칙을 만들까요?"라고 묻는 문장을 쓰는 Agent.
//   AI가 하는 일: 코드가 정한 규칙을 묻는 한 문장 쓰기
//   코드가 하는 일: 어떤 규칙인지 정하기(lib/rules.js 의 짝), 문장 검사(한 줄, 길이, 물음표), 맞지 않으면 정해 둔 문장 쓰기, 시간 제한, 기록
// 규칙은 여기서 만들지 않는다. 사람이 승인한 뒤 lib/approval.js 를 거쳐서만 생긴다.
// AI에게는 규칙의 글과 횟수만 보낸다. 위치, 역 이름, 길은 보내지 않는다.

const fs = require('node:fs');
const path = require('node:path');
const criteria = require('./criteria');
const rules = require('./rules');

const TIMEOUT_MS = 60000;
const LOG_FILE = path.join(__dirname, '..', 'output', 'agent.jsonl');
const MAX_LEN = 60;

const SYSTEM_PROMPT = [
  '너는 대중교통 길 안내에서, 이미 정해진 규칙 하나를 사용자에게 만들지 물어보는 문장을 쓰는 일만 한다.',
  '',
  '규칙',
  '- "규칙"에 적힌 내용을 바꾸거나 더하지 않는다. 다른 규칙을 만들지 않는다.',
  `- sentence 에 한국어 한 문장으로 적는다. 존댓말, ${MAX_LEN}자 이내, 물음표로 끝낸다.`,
  '- 예: "환승이 늘어나는 길은 앞으로 제안하지 않을까요?"',
  '- 규칙을 만들지 말지는 사용자가 정한다. 이미 만들었다고 쓰지 않는다.',
].join('\n');

const SCHEMA = { type: 'object', additionalProperties: false, required: ['sentence'], properties: { sentence: { type: 'string' } } };

function buildPrompt(key) {
  return JSON.stringify({ 규칙: criteria.RULES[key].label, '같은 이유로 거절한 횟수': rules.NUM.needed, 기간: `${rules.NUM.windowDays}일` }, null, 1);
}

// AI가 쓴 문장을 검사한다. 한 줄, 길이, 물음표. 맞지 않으면 null.
function cleanSentence(text) {
  if (typeof text !== 'string') return null;
  const s = text.replace(/\s+/g, ' ').trim();
  const n = [...s].length;
  if (n < 5 || n > MAX_LEN || !s.endsWith('?')) return null;
  return s;
}

function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// 오류를 던지지 않는다. AI가 못 쓰면 코드에 정해 둔 문장을 쓴다(그래서 제안은 언제나 나온다).
// 돌려주는 것: { proposal: { key, text, byAi }, totalMs }
async function run({ key, mode }, deps = {}) {
  const { askAi, runId = null } = deps;
  const logFile = deps.logFile || LOG_FILE;
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  const started = Date.now();
  let sentence = null;
  try {
    const answer = await withTimeout(askAi({ systemPrompt: SYSTEM_PROMPT, prompt: buildPrompt(key), schema: SCHEMA, timeoutMs }), timeoutMs);
    if (answer && answer.ok && answer.output && typeof answer.output === 'object') sentence = cleanSentence(answer.output.sentence);
  } catch {
    sentence = null;
  }
  const proposal = { key, text: sentence || criteria.RULES[key].ask, byAi: Boolean(sentence) };
  const totalMs = Date.now() - started;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), runId, mode, kind: 'rule', rule: key, byAi: proposal.byAi, ms: totalMs }) + '\n');
  } catch {
    // 기록을 못 남겨도 안내는 계속한다.
  }
  return { proposal, totalMs };
}

module.exports = { TIMEOUT_MS, MAX_LEN, SYSTEM_PROMPT, SCHEMA, buildPrompt, cleanSentence, run };
