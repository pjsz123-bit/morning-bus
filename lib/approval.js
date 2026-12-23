'use strict';
// 사람의 승인 기록. output/approvals.jsonl 에 한 줄씩 남기고, 계획을 바꾸기 전에 확인한다.
// 재생/실시간 어느 모드에서든 같은 코드를 쓴다.
// AI나 화면이 승인을 건너뛰는 것을 막는 용도다. 사람이 기록 파일을 직접 고치는 것까지는 막지 못한다.

const fs = require('node:fs');
const path = require('node:path');

const LOG_FILE = path.join(__dirname, '..', 'output', 'approvals.jsonl');
const DECISIONS = ['approved', 'rejected'];

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function append(logFile, entry) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
}

function readAll(logFile = LOG_FILE) {
  if (!fs.existsSync(logFile)) return [];
  const records = [];
  for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // 깨진 줄은 승인으로 치지 않는다.
    }
  }
  return records;
}

// 이 제안에 대한 사람의 결정. 없으면 null.
function decisionFor(proposalId, { logFile = LOG_FILE } = {}) {
  return readAll(logFile).find((r) => r.kind === 'decision' && r.proposalId === proposalId) || null;
}

// 승인 또는 거절을 기록한다. 한 제안에는 처음 한 번만 받는다.
function record({ proposalId, decision, mode, from, to }, { logFile = LOG_FILE } = {}) {
  if (typeof proposalId !== 'string' || proposalId === '') throw fail('BAD_REQUEST', '제안 번호가 없습니다.');
  if (!DECISIONS.includes(decision)) throw fail('BAD_REQUEST', '승인 또는 거절만 할 수 있습니다.');
  if (decisionFor(proposalId, { logFile })) throw fail('ALREADY_DECIDED', '이미 결정한 제안입니다.');
  const entry = { kind: 'decision', proposalId, decision, mode, from, to };
  append(logFile, entry);
  return entry;
}

// 계획을 바꾼다. 승인 기록이 있을 때만 새 계획(to)을 돌려준다.
// 기록이 없거나 거절이면 바꾸지 않고, 거절했다는 사실을 남긴 뒤 오류로 멈춘다.
function changePlan({ proposalId, mode, from, to }, { logFile = LOG_FILE } = {}) {
  const found = typeof proposalId === 'string' && proposalId !== '' ? decisionFor(proposalId, { logFile }) : null;
  if (!found || found.decision !== 'approved') {
    const why = found ? '거절된 제안입니다.' : '승인 기록이 없습니다.';
    append(logFile, { kind: 'refused', proposalId: String(proposalId).slice(0, 100), mode, why });
    throw fail('APPROVAL_REQUIRED', `계획을 바꾸지 않았습니다. ${why}`);
  }
  append(logFile, { kind: 'changed', proposalId, mode, from, to });
  return { routeNo: to.routeNo, busAtMin: to.busAtMin };
}

// 사람이 화면에서 길을 직접 골랐다는 기록. AI의 제안이 아니라서 승인 절차가 없다(고른 것 자체가 사람의 결정이다).
function recordPick({ mode, pick, from, to }, { logFile = LOG_FILE } = {}) {
  const entry = { kind: 'picked', by: '사람이 고름', mode, pick, from, to };
  append(logFile, entry);
  return entry;
}

// 승인·거절 말고 남겨 둘 일: 거절한 이유(코드만), 사람이 규칙을 지움. 글은 받지 않는다.
const NOTE_KINDS = ['reason', 'rule-removed'];
function recordNote(entry, { logFile = LOG_FILE } = {}) {
  if (!entry || !NOTE_KINDS.includes(entry.kind)) throw fail('BAD_REQUEST', '남길 수 없는 기록입니다.');
  append(logFile, entry);
  return entry;
}

module.exports = { recordNote, recordPick, LOG_FILE, DECISIONS, readAll, decisionFor, record, changePlan };
