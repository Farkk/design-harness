import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compile } from '../figma-builder/compile.mjs';
import { inspectLayout } from '../figma-validator/audit.mjs';
import { catalog } from './catalog.mjs';

const sync = new Function(readFileSync(new URL('sync.js', import.meta.url), 'utf8') + '\nreturn sync;')();
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// Имитируем только границы MCP и оболочки. План, сканер и запись индекса настоящие.
function fixture(t) {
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
  const command = (action, ...args) => JSON.parse(execFileSync(process.execPath,
    ['skills/figma-design-system/cache.mjs', action, project, fileKey, ...args], { encoding: 'utf8' }));
  const configure = (name, data) => writeFileSync(join(project, 'figma', fileKey + '.' + name + '.json'),
    JSON.stringify({ fileKey, ...data }));
  return { refresh, snapshot, variable, button, page, figma, command, configure };
}

test('Повторная сверка, изменения с прежним ID, удаление и недоступная страница', async t => {
  const { refresh, snapshot, variable, button, page, figma } = fixture(t);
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

test('Сверка эталонов передаёт только изменённые данные и переживает новый процесс', async t => {
  const { refresh, snapshot, button, figma, command, configure } = fixture(t);
  const page = { type: 'PAGE', name: 'Ready', id: '1:3' };
  figma.root.children[1] = page;
  const read = figma.getNodeByIdAsync;
  const screens = ['3:1','3:2'].map((id,i) => {
    const root = { id, type:'FRAME', name:'FAQ', parent:page, visible:true, layoutMode:'VERTICAL',
      width:400, height:800, itemSpacing:16 };
    root.children = Array.from({ length: 20 }, (_,j) => ({
      id: (4+i) + ':' + j, parent:root, type:'INSTANCE', visible:j !== 19, width:400, height:40,
      getMainComponentAsync: () => button, componentProperties: {
        Label:{type:'TEXT',value:'Закрытый текст'}, State:{type:'VARIANT',value:'Open'}
      }
    }));
    return root;
  });
  button.componentPropertyDefinitions = {};
  figma.getNodeByIdAsync = id => [page, ...screens].find(s => s.id === id) ?? read(id);
  await refresh();
  const config = { screens: screens.map(({id}) => ({ id, pageId:page.id, context:'FAQ', device:'Mobile' })),
    exclude:['4:0'] };
  configure('references', config);
  assert.equal(command('profile').stale, true);
  const cold = await refresh('usage');
  assert.equal(cold.calls, 1);
  assert.equal(cold.received, 39);
  assert.ok(!snapshot().includes('Закрытый текст'));
  assert.equal(command('pick','Button').count, 37);
  const warm = await refresh('usage');
  assert.equal(warm.calls, 1);
  assert.equal(warm.received, 0);
  assert.ok(warm.responseBytes < cold.responseBytes);
  screens[0].itemSpacing = 24;
  assert.equal((await refresh('components,usage')).received, 19);
  assert.equal(command('blocks','3:1').matches[0].gap,24);
  await refresh('components');
  assert.equal(command('pick','Button').count,37);
  configure('preferences', { choices:[{query:'CTA',component:button.id,referenceId:'4:1'}] });
  assert.equal(command('pick','CTA').referenceId,'4:1');
  assert.equal(command('pick','CTA').reason,'decision');
  const before = snapshot();
  screens[0].visible = false;
  await assert.rejects(refresh('usage'), /эталон/);
  assert.equal(snapshot(),before);
  configure('references', { screens:config.screens.slice(1) });
  assert.equal((await refresh('usage')).removed,19);
  assert.equal(command('pick','Button').count,19);
});

test('Каталог различает сценарии, исключения и сохранённый выбор', () => {
  const screens = ['Услуги','Вакансии'].map((context,i) =>
    ({ id: '3:' + i, context, pageId: '1:2', device: i ? 'Mobile' : 'Desktop' }));
  const references = { screens, exclude: [] };
  const index = { fileKey: 'Sample', pages: [{id:'1:2'}], references, sources: {
    '1:1': { kind: 'components', data: { 'components/0': [
      { id: '2:1', name: 'Row', type: 'COMPONENT_SET', parents: ['5:1'] },
      { id: '2:2', name: 'Row / Compact', type: 'COMPONENT_SET', parents: ['5:2'] }
    ] } },
    'usage:1:2': { kind: 'usage', data: {
      'usage/3:0': [{id:'3:0',name:'FAQ',gap:0}, {id:'4:1',parent:'3:0',component:'2:1'}],
      'usage/3:1': [{id:'3:1',name:'Jobs'}, {id:'4:2',parent:'3:1',component:'2:2'},
        {id:'4:3',parent:'3:1',component:'2:2'}]
    } }
  } };
  const select = prefs => catalog(index, references, prefs);
  assert.equal(select().pick('Row').status, 'ask');
  assert.deepEqual(select().alternatives(), {});
  assert.equal(select().pick('Row', 'Услуги', 'Mobile').referenceId, '4:1');
  assert.equal(select().pick('Row', 'FAQ').gap, 0);
  assert.equal(select().pick('Row', undefined, 'Mobile').component, '2:2');
  assert.equal(select({ allow:['5:1'] }).pick('Row').component, '2:1');
  const choices = [{ query:'Row',component:'2:2' }, { query:'Row',component:'2:1',context:'Вакансии' }];
  const active = select({ choices });
  assert.equal(active.pick('Row', 'Услуги').component, '2:2');
  assert.equal(active.pick('Row', 'Вакансии').component, '2:1');
  assert.throws(() => select({ choices, exclude:['5:2'] }).pick('Row'), /недоступен/);
  assert.throws(() => select({ choices:[...choices, choices[0]] }).pick('Row'), /Конфликт/);
  assert.throws(() => catalog(index, { screens, exclude:['4:1'] }).pick('Row'), /сверку usage/);
  const node = { type:'INSTANCE',name:'Test',parentId:'1:3',use:'Row',context:'Вакансии' };
  const plan = { fileKey:'Sample', pageId:'1:2', nodes:[node] };
  const job = compile(index, plan, 'check', active);
  const request = JSON.parse(job.code.split('\n')[0].slice('const request = '.length, -1));
  assert.equal(request.nodes[0].referenceId,'4:1');
  assert.deepEqual(request.resources.map(r => r.id), ['2:1']);
  delete node.context;
  assert.throws(() => compile(index, plan, 'check', select()), /Уточни выбор/);
  delete node.use;
  node.component = '2:2';
  assert.throws(() => compile(index, plan, 'check', select({ exclude:['5:2'] })), /исключён/);
  const limited = catalog(index, { screens:screens.slice(0, 1), exclude:[] });
  const compare = new Function(readFileSync(new URL('../figma-validator/run.js', import.meta.url), 'utf8') +
    '\nreturn compareCatalog;')();
  const report = compare({ references:[['2:2','9:8','component']], modes:[] },
    { ids:['2:1','2:2'], alternatives:limited.alternatives() });
  assert.equal(report.systemIssues, 0);
  assert.equal(report.componentReview[0].referenceId, '4:1');
  const blocked = compare({ references:[['2:2','9:8','component']], modes:[] },
    { ids:['2:1','2:2'], blocked:['2:2'] });
  assert.equal(blocked.systemExamples[0][0], 'excludedComponent');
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

test('Одинаковые ссылки в слоте различаются по ID и проверяется видимая подпись', async () => {
  const page = { id:'1:1', name:'Draft', type:'PAGE', children:[] };
  const source = { id:'1:2', type:'PAGE' };
  const master = { id:'2:1', name:'Nav', parent:source, type:'COMPONENT',
    componentPropertyDefinitions:{}, findAllWithCriteria:()=>[] };
  const properties = { Label:{type:'TEXT'} };
  const link = { ...master,id:'2:2',name:'Link',componentPropertyDefinitions:properties };
  const index = { fileKey:'Sample',pages:[{id:page.id,name:page.name}],sources:{
    [source.id]:{data:{'components/0': [{id:master.id,name:'Nav',type:'COMPONENT'},
      {id:link.id,name:'Link',type:'COMPONENT',properties}]}}
  }};
  const frame = {id:'3:1',parent:page,type:'FRAME',children:[],width:400,height:80};
  const nav = {id:'3:2',parent:frame,name:'Nav',type:'INSTANCE',getMainComponentAsync:()=>master,
    width:300,height:24,visible:true,findAllWithCriteria:()=>labels};
  const slot = {name:'Slot',type:'SLOT',parent:nav,visible:true};
  nav.children = [slot];
  const labels = ['Home','Old'].map(characters=>({characters,visible:true,
    getStyledTextSegments:()=>[{fontName:{family:'Sample',style:'Regular'}}]}));
  slot.children = labels.map((text,i)=>{
    const item = {id:'I3:2;4:' + i, parent:slot, type:'INSTANCE', name:'Link',visible:true,
      getMainComponentAsync:()=>link, setProperties({Label}) {
        this.componentProperties = {Label:{value:Label}};
        text.characters = Label;
      }};
    text.parent = item;
    return item;
  });
  const figma = {setCurrentPageAsync(){},loadFontAsync(){},
    getNodeByIdAsync:id=>[page,frame,nav,master,link].find(n=>n.id===id)};
  const target = {name:'Link',sourceId:'4:1'};
  const plan = {fileKey:index.fileKey,pageId:page.id,nodes:[{type:'INSTANCE',name:'Nav',
    id:nav.id,parentId:frame.id,component:master.id,visibleText:['Home','FAQ'],
    overrides:[{path:['Slot',target],component:link.id,props:{Label:'FAQ'}}]}]};
  const apply = () => new AsyncFunction('figma',compile(index,plan,'apply').code)(figma);
  const report = await apply();
  assert.deepEqual(labels.map(t=>t.characters),['Home','FAQ']);
  assert.ok(report.mutatedNodeIds.includes('I3:2;4:1'));
  slot.children[1].visible = false;
  await assert.rejects(apply(),/видимую подпись/);
  target.sourceId = '4:9';
  await assert.rejects(apply(),/уникальный путь/);
});

test('Пункт меню проходит проверку только внутри инстанса в варианте Link', async () => {
  const page = { id: '1:1', name: 'Draft', type: 'PAGE', children: [] };
  const library = { id: '1:2', type: 'PAGE' };
  const buttons = { id: '2:1', name: 'Button', type: 'COMPONENT_SET', parent: library };
  const master = { id: '2:2', type: 'COMPONENT', parent: buttons, variantProperties: { Style: 'Link' } };
  const label = { id: '3:3', type: 'TEXT', characters: 'Услуги', visible: true,
    getStyledTextSegments: () => [{ fontName: { family: 'Sample', style: 'Regular' } }] };
  const header = { id: '3:1', name: 'Menu', type: 'FRAME', parent: page, visible: true,
    width: 400, height: 80, findAllWithCriteria: () => [label] };
  const link = { id: '3:2', type: 'INSTANCE', parent: header, visible: true,
    children: [label], getMainComponentAsync: () => master };
  label.parent = link;
  header.children = [link];
  page.children = [header];
  const index = { fileKey: 'Sample', pages: [{ id: page.id, name: page.name }], sources: {
    [library.id]: { data: { 'components/0': [{ id: buttons.id, name: buttons.name, type: buttons.type,
      properties: { Style: { type: 'VARIANT', variantOptions: ['Link', 'Solid'] } } }] } }
  } };
  const figma = { setCurrentPageAsync() {}, loadFontAsync() {},
    getNodeByIdAsync: id => [page, buttons, header].find(node => node.id === id) };
  const item = { text: 'Услуги', component: buttons.id, variant: { Style: 'Link' } };
  const plan = { fileKey: index.fileKey, pageId: page.id, nodes: [{ type: 'FRAME', name: header.name,
    id: header.id, parentId: page.id, visibleText: [item] }] };
  const apply = () => new AsyncFunction('figma', compile(index, plan, 'apply').code)(figma);

  await apply();
  master.variantProperties.Style = 'Solid';
  await assert.rejects(apply(), /нужного компонента и варианта/);
  label.parent = header;
  header.children = [label];
  await assert.rejects(apply(), /нужного компонента и варианта/);
  item.variant.Style = 'Unknown';
  assert.throws(() => compile(index, plan), /Нет варианта для видимой подписи/);
});

test('При похожих именах для вставки нужен образец или проверенный ID', () => {
  const index = {
    fileKey: 'Sample', pages: [{ id: '1:2', name: 'Draft' }],
    sources: { '1:3': { data: { 'components/0': [
      { id: '2:1', name: 'Row', type: 'COMPONENT_SET' },
      { id: '2:2', name: 'Row / Compact', type: 'COMPONENT_SET' }
    ] } } }
  };
  const node = { type: 'INSTANCE', name: 'Item', parentId: '1:4', component: 'Row / Compact' };
  const plan = { fileKey: index.fileKey, pageId: '1:2', nodes: [node] };
  assert.throws(() => compile(index, plan), /referenceId/);
  node.component = 'Row';
  assert.throws(() => compile(index, plan), /referenceId/);
  node.referenceId = '1:6';
  assert.doesNotThrow(() => compile(index, plan));
  delete node.referenceId;
  node.component = '2:1';
  assert.doesNotThrow(() => compile(index, plan));
  node.replaceFrom = '2:2';
  assert.throws(() => compile(index, plan), /правке/);
});

test('Один локальный мастер обслуживает шесть карточек с независимыми текстовыми свойствами', async () => {
  let nextId = 0;
  const fontName = { family: 'Sample', style: 'Regular' };
  function shape(type, extra = {}) {
    return {
      id: type + ':' + nextId++, type, visible: true, x: 0, y: 0, width: 100, height: 24,
      paddingLeft: 0, paddingRight: 0, layoutSizingHorizontal: 'FIXED', layoutSizingVertical: 'FIXED',
      children: [], appendChild(child) { this.children.push(child); child.parent = this; },
      resize(width, height) { Object.assign(this, { width, height }); },
      findAllWithCriteria({ types }) {
        return this.children.flatMap(child => [...(types.includes(child.type) ? [child] : []),
          ...child.findAllWithCriteria({ types })]);
      },
      async setTextStyleIdAsync(id) { this.textStyleId = id; },
      async setFillStyleIdAsync(id) { this.fillStyleId = id; },
      ...extra
    };
  }
  const page = shape('PAGE', { name: 'Draft' });
  const styles = [{ id: 's:1', name: 'Body', type: 'TEXT', fontName },
    { id: 's:2', name: 'Ink', type: 'PAINT' }];
  const index = { fileKey: 'Sample', pages: [{ id: page.id, name: page.name }],
    sources: { base: { data: { 'styles/0': styles } } } };
  const figma = {
    getNodeByIdAsync: () => page, setCurrentPageAsync() {}, loadFontAsync() {},
    getStyleByIdAsync: id => styles.find(style => style.id === id),
    createAutoLayout: layoutMode => shape('FRAME', { layoutMode }),
    createText: () => shape('TEXT', { fontName, characters: '' }),
    createComponent() {
      const definitions = {};
      return shape('COMPONENT', {
        addComponentProperty(name, type, defaultValue) {
          assert.equal(type, 'TEXT');
          const key = name + '#' + Object.keys(definitions).length;
          definitions[key] = { type, value: defaultValue };
          return key;
        },
        createInstance() {
          const main = this;
          const instance = shape('INSTANCE', {
            getMainComponentAsync: async () => main,
            componentProperties: structuredClone(definitions),
            setProperties(props) {
              for (const [key, value] of Object.entries(props)) this.componentProperties[key].value = value;
            }
          });
          Object.defineProperty(instance, 'children', { get() {
            function inherit(layer, parent) {
              const copy = { ...layer, parent };
              const key = layer.componentPropertyReferences?.characters;
              if (key) copy.characters = instance.componentProperties[key].value;
              copy.children = layer.children.map(child => inherit(child, copy));
              return copy;
            }
            return main.children.map(layer => inherit(layer, instance));
          } });
          return instance;
        }
      });
    }
  };
  const field = name => ({ type: 'TEXT', name, text: name, property: name, style: 'Body', paintStyle: 'Ink' });
  const definition = { key: 'branch', name: 'Карточка филиала', width: 320,
    decision: { search: 'Эталон и индекс проверены', permission: 'Журнал: локальный мастер согласован' },
    children: [{ type: 'FRAME', name: 'Данные', children: [field('Адрес'), field('Расписание')] }] };
  const cards = Array.from({ length: 6 }, (_, index) => ({
    type: 'INSTANCE', name: 'Филиал ' + index, localComponent: definition.key,
    props: { Адрес: 'Адрес ' + index, Расписание: 'Часы ' + index },
    visibleText: ['Адрес ' + index, 'Часы ' + index]
  }));
  const plan = { fileKey: index.fileKey, pageId: page.id, localComponents: [definition],
    nodes: [{ type: 'FRAME', name: 'Филиалы', width: 360, children: cards }] };
  const run = action => new AsyncFunction('figma', compile(index, plan, action).code)(figma);

  const missingApproval = structuredClone(plan);
  delete missingApproval.localComponents[0].decision.permission;
  assert.throws(() => compile(index, missingApproval), /основание/);
  const unknownOverride = structuredClone(plan);
  unknownOverride.nodes[0].children[0].props['Опечатка'] = '';
  assert.throws(() => compile(index, unknownOverride), /свойство/);
  assert.equal((await run('check')).ready, true);
  assert.equal(page.children.length, 0);

  const result = await run('apply');
  const [master, section] = page.children;
  assert.equal(master.type, 'COMPONENT');
  assert.equal(result.localComponents[0].id, master.id);
  assert.equal(section.children.length, 6);
  const existingText = master.children[0].children.reverse();
  assert.equal(existingText[0].name, 'Расписание');
  for (const [index, instance] of section.children.entries()) {
    assert.equal(await instance.getMainComponentAsync(), master);
    assert.deepEqual(instance.findAllWithCriteria({ types: ['TEXT'] }).map(layer => layer.characters),
      ['Часы ' + index, 'Адрес ' + index]);
  }
  await assert.rejects(run('apply'), /существующий слой/);
  assert.equal(page.children.length, 2);
});

test('Замена сверяет образец и прежний набор до записи и допускает повтор', async () => {
  const page = { type: 'PAGE', id: '1:1', name: 'Draft', children: [] };
  const parent = { id: '1:2', type: 'FRAME', parent: page, children: [], width: 400, height: 100 };
  const source = { type: 'PAGE', id: '2:0' };
  function family(id, name, variantProperties) {
    const set = { id, name, type: 'COMPONENT_SET', parent: source, componentPropertyDefinitions: {} };
    const master = { id: id + '0', type: 'COMPONENT', parent: set, variantProperties, findAllWithCriteria: () => [] };
    set.children = [master];
    set.defaultVariant = master;
    return set;
  }
  const old = family('2:1', 'Row / Compact', { Size: 'S' });
  const next = family('2:2', 'Row', { State: 'Normal' });
  let swaps = 0;
  function row(id, master) {
    return { id, master, type: 'INSTANCE', parent, name: 'Item', width: 100, height: 24,
      getMainComponentAsync() { return this.master; }, findAllWithCriteria: () => [],
      swapComponent(value) { this.master = value; swaps++; } };
  }
  const sample = row('1:5', old.defaultVariant);
  const rows = [row('1:3', old.defaultVariant), row('1:4', old.defaultVariant)];
  parent.children = rows;
  const index = { fileKey: 'Sample', pages: [{ id: page.id, name: page.name }],
    sources: { [source.id]: { data: { 'components/0': [old, next] } } } };
  const plan = { fileKey: index.fileKey, pageId: page.id, nodes: rows.map(({ id, type, name }) => ({
    id, type, name, parentId: parent.id, referenceId: sample.id, component: next.id, replaceFrom: old.id
  })) };
  let reads = 0;
  const figma = { setCurrentPageAsync() {}, getNodeByIdAsync(id) {
    if (id === sample.id) reads++;
    return [page, parent, old, next, sample, ...rows].find(n => n.id === id);
  } };
  const apply = () => new AsyncFunction('figma', compile(index, plan, 'apply').code)(figma);
  await assert.rejects(apply(), /расходится с образцом/);
  assert.equal(reads, 1);
  sample.master = next.defaultVariant;
  rows[1].master = null;
  await assert.rejects(apply(), /другим компонентом/);
  rows[1].master = old.defaultVariant;
  delete plan.nodes[1].replaceFrom;
  await assert.rejects(apply(), /другим компонентом/);
  assert.equal(swaps, 0);
  plan.nodes[1].replaceFrom = old.id;
  await apply();
  await apply();
  assert.equal(swaps, 2);
  assert.ok(rows.every(n => n.master === next.defaultVariant));
});
