// Выполняется в functions.exec. Весь ответ MCP проходит напрямую в локальный кеш.
async function sync(tools, { project, fileKey, sessionId, scope = 'all', force = false }) {
  const names = {
    components: /^(components|компоненты)$/i,
    patterns: /^(patterns|паттерны|блоки)$/i,
    icons: /^(icons|иконки)$/i,
    rules: /^(старт|start|foundations|основы)$/i
  };
  const selected = scope === 'all' ? Object.keys(names) : scope.split(',');
  if (!project || !sessionId || !/^[a-zA-Z0-9_-]+$/.test(fileKey ?? '') ||
      selected.some(name => !['base', 'usage'].includes(name) && !Object.hasOwn(names, name))) {
    throw new Error('Проверь проект, ключ, сессию и разделы индекса');
  }
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  async function local(action) {
    const cmd = 'node skills/figma-design-system/cache.mjs ' + action.command + ' ' +
      quote(project) + ' ' + fileKey + (action.id ? ' ' + action.id : '');
    const result = await tools.exec_command({ cmd, max_output_tokens: 30000 });
    if (result.exit_code !== 0) throw new Error(result.output);
    return JSON.parse(result.output);
  }

  const plan = await local({ command: 'plan' });
  const refresh = selected.includes('usage') || scope === 'all';
  const usageOnly = scope === 'usage';
  if (usageOnly && !plan.known.base) throw new Error('Сначала выполни индексацию файла');
  if (selected.includes('usage') && !plan.references.screens.length) throw new Error('Укажи эталоны');
  const usage = { calls: 0, codeBytes: 0, responseBytes: 0 };
  const bytes = text => encodeURIComponent(text).replace(/%[0-9A-F]{2}/g, '_').length;
  function unpack({ pool, data }) {
    return data.map(([shape, ...values]) => Object.fromEntries(pool[shape].map((key, i) =>
      key.startsWith('*') ? [key.slice(1), pool[values[i]]] : [key, values[i]])));
  }
  async function inspect(kind, page, withBase = false, screens) {
    const prior = plan.known[screens ? 'usage:' + page.id : page?.id ?? 'base'];
    const known = !force && prior?.kind === kind ? { ...prior.hashes } : {};
    if (withBase) Object.assign(known, plan.known.base.hashes);
    const changes = {};
    let version;
    while (true) {
      const request = screens ? { page, known, screens, exclude: plan.references.exclude }
        : { kind, page, known, withBase };
      const code = 'const request = ' + JSON.stringify(request) + ';\n' +
        (screens ? plan.usageReader : plan.reader);
      usage.calls++;
      usage.codeBytes += bytes(code);
      const response = await tools.mcp__codex_apps__figma_use_figma({
        fileKey, sessionId, skillNames: 'figma-use',
        description: 'Сверить индекс ' + (page?.name ?? 'переменных и стилей'),
        code
      });
      const raw = response.content[0]?.text ?? '';
      usage.responseBytes += bytes(raw);
      if (response.isError) throw new Error(raw.slice(0, 500));
      let part;
      try {
        part = JSON.parse(raw);
      } catch {
        throw new Error('Ответ Figma не прочитан: ' + raw.slice(0, 200));
      }
      if (part.unchanged && !version) return { pages: part.pages, hashes: known, changes };
      if (!part.hashes || !part.changes) throw new Error('Нет контрольных сумм ' + kind);
      const signature = JSON.stringify([part.hashes, part.pages]);
      if (version && signature !== version) throw new Error('Данные изменились во время чтения ' + kind);
      version = signature;
      for (const [key, rows] of Object.entries(part.changes)) {
        changes[key] = screens && !Array.isArray(rows) ? unpack(rows) : rows;
        known[key] = part.hashes[key];
      }
      if (Object.entries(part.hashes).every(([key, hash]) => known[key] === hash)) {
        return { pages: part.pages, hashes: part.hashes, changes };
      }
      if (!Object.keys(part.changes).length) throw new Error('Нет прогресса чтения ' + kind);
    }
  }

  // На повторной сверке совмещаем глобальные данные и одну известную страницу.
  // У них разные префиксы групп, но общий лимит ответа и одна смена страницы.
  const canCombine = !force && plan.known.base && !Object.keys(plan.pages).length;
  const first = canCombine && Object.values(plan.known).find(source =>
    source.page && selected.includes(source.kind));
  const base = usageOnly ? { pages: plan.pagesKnown } :
    first ? await inspect(first.kind, first.page, true) : await inspect('base');
  const pages = base.pages;
  if (!Array.isArray(pages) || !pages.length) throw new Error('Не получен список страниц');
  delete base.pages;
  const active = { base: 'base' };
  const updates = usageOnly ? {} : { base };
  if (first) {
    const extra = { hashes: {}, changes: {} };
    for (const field of ['hashes', 'changes']) {
      for (const key of Object.keys(base[field])) {
        if (!key.startsWith(first.kind + '/')) continue;
        extra[field][key] = base[field][key];
        delete base[field][key];
      }
    }
    if (pages.some(p => p.id === first.page.id && p.name === first.page.name)) {
      updates[first.page.id] = extra;
    }
  }
  const mapped = {};
  for (const [kind, ids] of Object.entries(usageOnly ? {} : plan.pages)) {
    if (!Object.hasOwn(names, kind) || !Array.isArray(ids)) throw new Error('Проверь карту страниц');
    for (const id of ids) {
      if (mapped[id] || !pages.some(page => page.id === id)) {
        throw new Error('Неизвестный или повторный ID страницы ' + id);
      }
      mapped[id] = kind;
    }
  }
  const tasks = [];
  if (usageOnly) {
    for (const [id, source] of Object.entries(plan.known)) {
      if (source.kind !== 'usage') active[id] = source.kind;
    }
  }
  for (const page of usageOnly ? [] : pages) {
    const name = page.name.replace(/^[^\p{L}\p{N}]+/u, '').trim();
    const auto = Object.keys(names).find(kind => names[kind].test(name));
    const kind = mapped[page.id] ?? auto ?? plan.known[page.id]?.kind;
    if (!kind || (plan.pages[kind] && !mapped[page.id])) continue;
    active[page.id] = kind;
    if (updates[page.id] && first.kind !== kind) delete updates[page.id];
    if (selected.includes(kind) && !updates[page.id]) tasks.push({ page, kind });
  }
  if (refresh) {
    const grouped = new Map();
    for (const screen of plan.references.screens) {
      const page = pages.find(p => p.id === screen.pageId);
      if (!page) throw new Error('Проверь страницу эталона ' + screen.id);
      const key = 'usage:' + page.id;
      active[key] = 'usage';
      if (!grouped.has(key)) grouped.set(key, { key, kind: 'usage', page, screens: [] });
      grouped.get(key).screens.push(screen.id);
    }
    tasks.push(...grouped.values());
  } else {
    for (const [id, source] of Object.entries(plan.known)) {
      if (source.kind === 'usage' && pages.some(p => id === 'usage:' + p.id)) active[id] = 'usage';
    }
  }
  const results = await Promise.allSettled(tasks.map(({ page, kind, screens }) =>
    inspect(kind, page, false, screens)));
  for (const [i, result] of results.entries()) {
    if (result.status === 'rejected') throw result.reason;
    updates[tasks[i].key ?? tasks[i].page.id] = result.value;
  }

  const delta = { fileKey, revision: plan.revision, active, updates, pages, usageOnly,
    references: refresh ? plan.references : undefined };
  const id = plan.transaction;
  const path = plan.directory.replaceAll('\\', '/') + '/' + id + '.delta.json';
  if (/[\r\n]/.test(path)) throw new Error('Некорректный путь к проекту');
  await tools.apply_patch('*** Begin Patch\n*** Add File: ' + path + '\n+' +
    JSON.stringify(delta) + '\n*** End Patch');
  const result = await local({ command: 'commit', id });
  const missing = selected.filter(kind => !Object.values(active).includes(kind));
  const { pages: allPages, ...summary } = result;
  return { ...summary, ...usage, missing, pages: allPages.filter(p => active[p.id] || missing.length) };
}
