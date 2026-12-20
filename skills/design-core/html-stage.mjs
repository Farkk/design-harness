import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Действия берутся из прежнего сценария, без второй копии инструкций.
const steps = new Map([
  ['Анализ', [3, 4]],
  ['Ожидает ответов', [3, 4]],
  ['Ожидает подтверждения брифа', [4, 5]],
  ['Подбор референсов', [5, 6]],
  ['Ожидает выбора направления', [6]],
  ['Направление утверждено', [7]],
  ['Проектирование экранов', [7]],
  ['Карта экранов готова', [8]],
  ['Дизайн первого экрана', [8]],
  ['Ожидает утверждения первого экрана', [8, 9]],
  ['Дизайн остальных экранов', [9]],
  ['Подготовка материалов для клиента', [10]],
  ['Дизайн готов', []]
]);

export function currentStage(journal) {
  const statuses = [...journal.replaceAll('**', '').matchAll(/^Статус[ \t]*[—:–-][ \t]*(.+)$/gm)];
  const status = statuses[0]?.[1].trim();
  if (statuses.length !== 1 || !steps.has(status)) {
    throw new Error('Проверь активный статус в handoff.md и открой html-cycle.md');
  }
  const lines = readFileSync(new URL('./html-cycle.md', import.meta.url), 'utf8').trim().split(/\r?\n/);
  const find = prefix => {
    const line = lines.find(text => text.startsWith(prefix));
    if (!line) throw new Error('Изменился формат html-cycle.md, открой полный сценарий');
    return line;
  };
  return [
    find('| **' + status + '**'),
    find('При полном запуске'),
    ...[1, 2, ...steps.get(status)].map(n => find(n + '. ')),
    find('Если пользователь меняет')
  ].join('\n\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(currentStage(readFileSync(join(process.argv[2], 'handoff.md'), 'utf8')));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
