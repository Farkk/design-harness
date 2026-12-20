import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { route, packet } from './exchange.mjs';
import { currentStage } from './html-stage.mjs';

const read = file => readFileSync(file, 'utf8');
test('Продолжение читает нужные пункты всех прежних статусов и сохраняет согласования', () => {
  const text = read('skills/design-core/html-cycle.md');
  const stages = [...text.matchAll(/^\| \*\*(.+?)\*\* \|/gm)];
  assert.equal(stages.length, 13);
  for (const [,status] of stages) {
    const result = currentStage('Статус — ' + status);
    assert.ok(result.includes(status));
    assert.ok(result.length < text.length / 2);
  }
  const review = currentStage('**Статус:** Ожидает утверждения первого экрана');
  assert.match(review, /только после явного утверждения/);
  assert.doesNotMatch(review, /spawn_agent/);
  assert.throws(() => currentStage('Статус — Анализ\nСтатус — Дизайн готов'));
  assert.throws(() => currentStage('Неизвестный журнал'));
});
test('Режимы доступны отдельно, ссылки на роли и инструкции работают', () => {
  for (const file of ['AGENTS.md', ...['html','figma'].map(m => '.agents/skills/design-' + m + '/SKILL.md'),
    ...['html-cycle','exchange','design'].map(n => 'skills/design-core/' + n + '.md'),
    ...['figma-designer','art-director','reference-researcher','visual-designer'].map(n => 'roles/' + n + '.md')]) {
    const content = read(file);
    if (file.startsWith('.agents')) {
      assert.match(content, /^---\r?\nname: design-(html|figma)\r?\ndescription: [^<>\n]+\r?\n---/);
    }
    for (const [, target] of content.matchAll(/\]\(([^)#]+)\)/g)) {
      if (!target.includes('://')) assert.ok(existsSync(resolve(dirname(file),target)), file + ' → ' + target);
    }
  }
  const html = read('skills/design-core/html-cycle.md');
  assert.match(html, /только после явного утверждения/);
  assert.match(html, /Подготовка материалов для клиента/);
  assert.match(html, /Ожидает выбора направления/);
});

test('Полный HTML сохраняет четыре роли, точечная правка пропускает подготовку', () => {
  const agents = (mode, task) => route(mode, task).filter(x => x.run === 'agent').map(x => x.role);
  assert.deepEqual(agents('html','site'), ['analyst','reference-scout','reference-researcher','visual-designer']);
  assert.deepEqual(agents('html','edit'), ['visual-designer']);
  assert.deepEqual(agents('html','export'), ['visual-designer']);
  assert.deepEqual(agents('figma','edit'), []);
  assert.deepEqual(agents('figma','section'), []);
  assert.deepEqual(agents('figma','page'), ['reference-researcher','art-director']);
  assert.deepEqual(route('figma','site',['analyst','reference-scout','reference-researcher']),
    [{role:'figma-designer',run:'main'}, {role:'art-director',run:'agent'}]);
  assert.deepEqual(route('figma','memory'), []);
  assert.throws(() => route('figma','export'));
  assert.throws(() => route('html','site',['visual-designer']));
});

test('Обмен между процессами сохраняет прежний HTML, выделяет входы и проверяет версию', t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-test-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const open = (...args) => JSON.parse(execFileSync(process.execPath,
    ['skills/project-memory/open.mjs',root,...args],{encoding:'utf8'}));
  mkdirSync(join(root,'design'));
  const artifact = join(root,'design/index.html');
  writeFileSync(artifact,'<h1>Образец</h1>');
  writeFileSync(join(root,'handoff.md'),'Статус — Ожидает утверждения первого экрана');
  assert.equal(open('figma').defaultMode,'html');
  assert.equal(open().journal,'handoff.md');
  assert.equal(read(join(root,'handoff.md')),'Статус — Ожидает утверждения первого экрана');
  const role = 'visual-designer';
  const page = { path:'design/index.html',roles:[role] };
  const task = { mode:'html',kind:'page',version:'v2',goal:'Проверить правку',
    decisions:['Обновить текст','Обновить текст'],inputs:[page,page,
      {path:'private.md', roles:['analyst']}] };
  writeFileSync(join(root,'exchange.json'),JSON.stringify(task));
  const result = JSON.parse(execFileSync(process.execPath,
    ['skills/design-core/exchange.mjs',root,'html',role],{encoding:'utf8'}));
  assert.equal(result.inputs.length,1);
  assert.ok(existsSync(result.instruction));
  assert.equal(result.decisions.length,1);
  assert.ok(packet(root,'html',task,'art-director').instruction.endsWith('design.md'));
  assert.ok(!JSON.stringify(result).includes('Образец'));
  assert.throws(() => packet(root,'figma',task,role), /режима/);
  assert.throws(() => packet(root,'html',task,'analyst'), /роль/);
  page.stamp = result.inputs[0].stamp;
  writeFileSync(artifact,'<h1>Другая версия</h1>');
  assert.throws(() => packet(root,'html',task,role), /версия/);
  for (const path of ['figma/handoff.md', 'figma/cache/index.json', resolve('AGENTS.md')]) {
    if (path.includes('cache')) {
      mkdirSync(join(root,'figma/cache'));
      writeFileSync(join(root,path),'{}');
    }
    assert.throws(() => packet(root,'html',{...task,inputs:[{path,roles:[role]}]},role), /источник/);
  }
});
