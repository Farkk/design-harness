import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const roles = ['analyst','reference-scout','reference-researcher','visual-designer','figma-designer','art-director'];
const preparation = roles.slice(0, 3);

export function route(mode, task, ready = []) {
  if (!['html','figma'].includes(mode)) throw new Error('Проверь режим');
  const figma = mode === 'figma';
  const designer = figma ? 'figma-designer' : 'visual-designer';
  const flows = {
    memory: [], edit: [designer], section: [designer,'art-director'],
    page: ['reference-researcher',designer,'art-director'],
    site: [...preparation,designer,'art-director'], review: ['art-director'],
    ...(!figma && { export: [designer] })
  };
  if (!Object.hasOwn(flows,task) || !Array.isArray(ready) || ready.some(r => !preparation.includes(r))) {
    throw new Error('Проверь задачу и завершённые этапы');
  }
  return flows[task].filter(role => !ready.includes(role)).map(role => {
    const independent = role === 'art-director' ? figma && ['page','site'].includes(task)
      : role !== 'figma-designer';
    return { role, run: independent ? 'agent' : 'main' };
  });
}

function required(s) {
  if (typeof s !== 'string' || !s.trim()) throw new Error('Пустое поле передачи');
  return s.trim();
}

// В обмен попадают ссылки и короткие решения. Тело исходника не читается.
function pointer(base, input, mode) {
  const name = required(input.path);
  if (/^https?:\/\//i.test(name)) return { path: new URL(name).href };
  const path = realpathSync(resolve(base, name));
  const local = relative(base, path);
  const parts = local.toLowerCase().split(sep);
  if (isAbsolute(local) || parts[0] === '..' || parts.includes('cache') ||
      (mode === 'html' && parts[0] === 'figma' && parts[1] === 'handoff.md') ||
      (mode === 'figma' && local.toLowerCase() === 'handoff.md')) {
    throw new Error('Проверь источник обмена ' + name);
  }
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error('Укажи конкретный файл ' + name);
  return { path, stamp: stat.size + '@' + stat.mtimeMs };
}

export function packet(folder, mode, task, role) {
  if (mode !== task.mode) throw new Error('Передача другого режима');
  const steps = route(mode, task.kind, task.ready);
  const step = steps.find(s => s.role === role);
  if (!step) throw new Error('Эта роль не требуется');
  const project = realpathSync(folder);
  const journal = pointer(project, { path: mode === 'html' ? 'handoff.md' : 'figma/handoff.md' }, mode).path;
  const inputs = new Map();
  for (const item of task.inputs ?? []) {
    if (!Array.isArray(item.roles) || !item.roles.length || item.roles.some(r => !roles.includes(r))) {
      throw new Error('Укажи получателей для каждого материала');
    }
    if (!item.roles.includes(role)) continue;
    const source = pointer(project, item, mode);
    if (item.stamp && source.stamp !== item.stamp) throw new Error('Изменилась версия ' + item.path);
    if (item.section) source.section = required(item.section);
    inputs.set(JSON.stringify(source), source);
  }
  const lines = list => [...new Set((list ?? []).map(required))];
  const instruction = mode === 'html' && role === 'art-director'
    ? fileURLToPath(new URL('./design.md', import.meta.url))
    : fileURLToPath(new URL('../../roles/' + role + '.md', import.meta.url));
  return { ...step, mode, project, journal, instruction,
    version: required(task.version), goal: required(task.goal), decisions: lines(task.decisions),
    checks: lines(task.checks), inputs: [...inputs.values()] };
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  try {
    const [folder, mode, role] = process.argv.slice(2);
    if (!folder || !['html','figma'].includes(mode)) throw new Error('Укажи проект и режим');
    const file = join(folder, mode === 'figma' ? 'figma' : '', 'exchange.json');
    const task = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (mode !== task.mode) throw new Error('Передача другого режима');
    const out = role ? packet(folder,mode,task,role) : route(mode,task.kind,task.ready);
    console.log(JSON.stringify(out));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
