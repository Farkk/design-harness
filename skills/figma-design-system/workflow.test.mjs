import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compile } from '../figma-builder/compile.mjs';
import { inspectLayout } from '../figma-validator/audit.mjs';

const sync = new Function(readFileSync(new URL('sync.js', import.meta.url), 'utf8') + '\nreturn sync;')();
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// Имитируем только границы MCP и оболочки. План, сканер и запись индекса настоящие.
test('Повторная сверка, изменения с прежним ID, удаление и недоступная страница', async t => {
  const project = mkdtempSync(join(tmpdir(), 'harness-figma-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const fileKey = 'Sample';
  const folder = join(project, 'figma/cache', fileKey);
  const snapshot = () => readFileSync(join(folder, 'index.json'), 'utf8');
  const variable = { id: 'V:1', name: 'gap', resolvedType: 'FLOAT', valuesByMode: { m: 16 } };
  const button = { id: '2:1', name: 'Button', type: 'COMPONENT', children: [] };
  const page = { id: '1:2', name: 'Components', type: 'PAGE', findAllWithCriteria: () => [button] };
  const empty = () => [];
  const figma = {
    root: { children: [page, { id: '1:3', name: 'Draft' }] },
    getNodeByIdAsync: () => page, setCurrentPageAsync: () => {},
    variables: { getLocalVariableCollectionsAsync: empty, getLocalVariablesAsync: () => [variable] },
    getLocalTextStylesAsync: empty, getLocalEffectStylesAsync: empty,
    getLocalPaintStylesAsync: empty, getLocalGridStylesAsync: empty
  };
  const tools = {
    exec_command({ cmd }) {
      const action = cmd.includes('cache.mjs plan ') ? 'plan' : 'commit';
      const args = ['skills/figma-design-system/cache.mjs', action, project, fileKey];
      if (action === 'commit') args.push(cmd.split(' ').at(-1));
      const output = execFileSync(process.execPath, args, { encoding: 'utf8' });
      return { exit_code: 0, output };
    },
    apply_patch(patch) {
      const [, id, payload] = patch.match(/\/([0-9a-f-]+)\.delta\.json\n\+(.+)\n/);
      writeFileSync(join(folder, id + '.delta.json'), payload, { flag: 'wx' });
    },
    async mcp__codex_apps__figma_use_figma({ code }) {
      const data = await new AsyncFunction('figma', code)(figma);
      return { content: [{ text: JSON.stringify(data) }] };
    }
  };
  const refresh = (scope = 'components') => sync(tools, { project, fileKey, sessionId: 'test', scope });
  const cold = await refresh();
  assert.equal(cold.calls, 2);
  const warm = await refresh();
  assert.equal(warm.calls, 1);
  assert.equal(warm.received, 0);
  assert.ok(warm.responseBytes < cold.responseBytes);
  variable.valuesByMode.m = 24;
  button.name = 'Button XL';
  assert.deepEqual((await refresh()).changed.sort(), ['components', 'variables']);
  const saved = JSON.parse(snapshot());
  assert.equal(Object.values(saved.sources.base.data).flat()[0].valuesByMode.m, 24);
  assert.equal(Object.values(saved.sources[page.id].data).flat()[0].name, 'Button XL');
  const before = snapshot();
  figma.getNodeByIdAsync = () => null;
  await assert.rejects(refresh(), /Страница изменилась/);
  assert.equal(snapshot(), before);
  figma.getNodeByIdAsync = () => page;
  page.name = 'Кнопки проекта';
  assert.equal((await refresh()).counts.components, 1);
  figma.root.children.shift();
  const after = await refresh();
  assert.equal(after.removed, 1);
  assert.equal(after.counts.variables, 1);
});

test('Две ширины получают отдельный охват за один проход', async () => {
  function group(id, size) {
    return {
      id, type: 'GROUP', visible: true,
      children: Array.from({ length: size }, (_, i) => ({ id: id + '-' + i, type: 'VECTOR', visible: true }))
    };
  }
  const result = await inspectLayout([group('desk', 216), group('mobile', 192)]);
  assert.equal(result.visited, 410);
  assert.deepEqual(result.limits, []);
  const capped = await inspectLayout([group('desk', 500), group('mobile', 120)]);
  assert.deepEqual(capped.coverage.map(c => [c.visited, c.partial]), [[400, true], [121, false]]);
});

test('План разрешает свойства вложенных инстансов и проверяет адрес образца', () => {
  const index = {
    fileKey: 'Sample', pages: [{ id: '1:2', name: 'Draft' }],
    sources: { '1:3': { data: { 'components/0': [
      { id: '2:1', type: 'COMPONENT', name: 'Card' },
      { id: '2:2', type: 'COMPONENT', name: 'Button', properties: { 'Label#2': { type: 'TEXT' } } }
    ] } } }
  };
  const source = { name: 'Header', id: '1:10', parentId: '1:9' };
  const plan = { fileKey: index.fileKey, pageId: '1:2', nodes: [
    { type: 'FRAME', name: 'Example', width: 402, children: [
      { type: 'FRAME', name: 'Header', source },
      { type: 'INSTANCE', name: 'Info', component: 'Card',
        overrides: [{ path: ['Action'], component: 'Button', props: { Label: 'Открыть' } }] }
    ] }
  ] };
  const compiled = compile(index, plan, 'apply');
  assert.ok(compiled.code.includes('"Label#2":"Открыть"'));
  new AsyncFunction('figma', compiled.code);
  delete source.parentId;
  assert.throws(() => compile(index, plan), /родитель/);
});
