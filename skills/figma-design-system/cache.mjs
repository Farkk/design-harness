import { randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';

const schema = 1;
const [action, folder, fileKey, kind, query, offset = '0'] = process.argv.slice(2);
if (!folder || !/^[a-zA-Z0-9_-]+$/.test(fileKey ?? '')) {
  throw new Error('Укажи команду, папку проекта и ключ файла Figma');
}
const directory = resolve(folder, 'figma/cache', fileKey);
const index = join(directory, 'index.json');
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));

// Эта же функция выполняется внутри Figma. Сравниваем сериализованные записи,
// включая значения режимов и привязки, даже если имена и количество прежние.
function fingerprint(text) {
  let first = 5381;
  let second = 17;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    first = (first * 33 + code) >>> 0;
    second = (second * 65599 + code) >>> 0;
  }
  return first.toString(36) + '-' + second.toString(36);
}

function snapshot() {
  if (!existsSync(index)) return { schema, fileKey, revision: null, sources: {} };
  const saved = read(index);
  if (saved.fileKey !== fileKey || saved.schema !== schema || !saved.revision) {
    throw new Error('Ключ или версия индекса не совпадают. Проверь файл ' + index);
  }
  for (const source of Object.values(saved.sources)) {
    for (const [key, hash] of Object.entries(source.hashes)) {
      if (fingerprint(JSON.stringify(source.data[key])) !== hash) {
        throw new Error('Повреждён индекс ' + index + ', группа ' + key);
      }
    }
  }
  return saved;
}

function plan() {
  const saved = snapshot();
  const config = resolve(folder, 'figma', fileKey + '.pages.json');
  const known = {};
  for (const [id, source] of Object.entries(saved.sources)) {
    const page = saved.pages?.find(entry => entry.id === id);
    known[id] = { kind: source.kind, hashes: source.hashes, page };
  }
  mkdirSync(directory, { recursive: true });
  const scanner = readFileSync(new URL('./inspect.js', import.meta.url), 'utf8');
  return {
    directory, revision: saved.revision, known, transaction: randomUUID(),
    pages: existsSync(config) ? read(config) : {},
    reader: fingerprint.toString() + '\n' + scanner
  };
}

function summary(saved) {
  const counts = {};
  const checked = {};
  for (const [id, source] of Object.entries(saved.sources)) {
    checked[id] = source.checkedAt;
    for (const [bucket, rows] of Object.entries(source.data)) {
      const name = bucket.split('/')[0];
      counts[name] = (counts[name] ?? 0) + rows.length;
    }
  }
  return { fileKey, counts, checked, pages: saved.pages };
}

function merge(saved, delta) {
  if (saved.revision !== delta.revision || delta.fileKey !== fileKey) {
    throw new Error('Проект уже обновлён или выбран другой файл. Повтори проверку.');
  }
  const sources = {};
  const checkedAt = new Date().toISOString();
  let received = 0;
  let removed = 0;
  const changed = new Set();
  for (const [id, sourceKind] of Object.entries(delta.active)) {
    const old = saved.sources[id];
    const update = delta.updates[id];
    if (!update) {
      if (old?.kind === sourceKind) sources[id] = old;
      continue;
    }
    const data = {};
    for (const [key, hash] of Object.entries(update.hashes)) {
      const rows = update.changes[key] ?? old?.data[key];
      if (!Array.isArray(rows) || !rows.length || fingerprint(JSON.stringify(rows)) !== hash) {
        throw new Error('Неполные данные ' + id + ' / ' + key);
      }
      data[key] = rows;
      if (update.changes[key]) {
        received += rows.length;
        changed.add(key.split('/')[0]);
      }
    }
    sources[id] = { kind: sourceKind, checkedAt, hashes: update.hashes, data };
  }
  if (!delta.updates.base || !sources.base) throw new Error('Пропущена проверка файла');
  for (const [id, source] of Object.entries(saved.sources)) {
    const current = new Set(Object.values(sources[id]?.data ?? {}).flat().map(row => row.id));
    for (const [key, rows] of Object.entries(source.data)) {
      for (const row of rows) {
        if (current.has(row.id)) continue;
        removed++;
        changed.add(key.split('/')[0]);
      }
    }
  }
  const next = { schema, fileKey, revision: randomUUID(), pages: delta.pages, sources };
  return { next, received, removed, changed: [...changed] };
}

function commit() {
  if (!/^[a-zA-Z0-9-]+$/.test(kind ?? '')) throw new Error('Нужен ID обновления');
  const input = join(directory, kind + '.delta.json');
  const lock = join(directory, 'commit.lock');
  const temp = join(directory, kind + '.tmp');
  try {
    const delta = read(input);
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
    try {
      const { next, received, removed, changed } = merge(snapshot(), delta);
      writeFileSync(temp, JSON.stringify(next), { flag: 'wx' });
      renameSync(temp, index);
      return { ...summary(next), received, removed, changed };
    } finally {
      unlinkSync(lock);
    }
  } finally {
    if (existsSync(input)) unlinkSync(input);
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function find(saved) {
  if (!kind || !query || !/^\d+$/.test(offset)) {
    throw new Error('Укажи раздел, запрос и при необходимости число пропускаемых совпадений');
  }
  const rows = [];
  for (const [page, source] of Object.entries(saved.sources)) {
    for (const [bucket, group] of Object.entries(source.data)) {
      if (bucket.startsWith(kind + '/')) {
        for (const item of group) rows.push({ page, checkedAt: source.checkedAt, ...item });
      }
    }
  }
  const term = query.toLowerCase();
  const exact = rows.filter(row => row.id === query || row.name.toLowerCase() === term);
  const hits = exact.length ? exact : rows.filter(row =>
    row.name.toLowerCase().includes(term) || row.text?.toLowerCase().includes(term)
  );
  if (kind === 'rules') hits.sort((a, b) => a.order - b.order);
  const start = Number(offset);
  const matches = hits.slice(start, start + 10);
  if (kind === 'variables' && matches.length) {
    const records = Object.values(saved.sources.base.data).flat();
    const byId = new Map(records.map(row => [row.id, row]));
    for (const match of matches) {
      const collection = byId.get(match.variableCollectionId);
      match.collection = collection?.name;
      match.modes = collection?.modes.map(mode => {
        const value = match.valuesByMode[mode.modeId];
        const alias = value?.type === 'VARIABLE_ALIAS' ? byId.get(value.id)?.name : undefined;
        return { ...mode, alias };
      });
    }
  }
  return { total: hits.length, matches };
}

async function run() {
  if (action === 'plan') return plan();
  if (action === 'commit') return commit();
  const saved = snapshot();
  if (!saved.revision) throw new Error('Сначала выполни индексацию файла');
  if (action === 'build' || action === 'audit') {
    const { auditJob, localCatalog } = await import('../figma-validator/audit.mjs');
    let job;
    if (action === 'audit') job = auditJob(saved, kind, query);
    else {
      const { compile } = await import('../figma-builder/compile.mjs');
      job = compile(saved, read(kind), query);
    }
    if (job.action !== 'check') job.catalog = localCatalog(saved);
    return job;
  }
  if (action === 'status') return summary(saved);
  if (action === 'find') return find(saved);
  throw new Error('Команды: plan, commit, status, find, build, audit');
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
