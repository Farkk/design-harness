import { relatedComponents } from './related.mjs';

const norm = value => (value ?? '').trim().toLowerCase().replace(/\s*\/\s*/g, '/');
const matches = (scope, value) => !scope || norm(scope) === norm(value);

export function catalog(index, refs, preferences = {}) {
  const { allow = [], exclude = [], choices = [] } = preferences;
  const valid = value => typeof value === 'string' && value.trim();
  if (![allow, exclude, choices].every(Array.isArray) || ![...allow, ...exclude].every(valid) ||
      choices.some(c => !valid(c.query) || !valid(c.component) ||
        ['device', 'context', 'referenceId'].some(key => key in c && !valid(c[key])))) {
    throw new Error('Проверь настройки компонентов и область решений');
  }

  const assets = new Map();
  const blocked = new Set(exclude);
  const icons = new Set();
  const tokens = new Map();
  for (const [page, source] of Object.entries(index.sources)) {
    if (source.kind === 'usage') continue;
    for (const [bucket, items] of Object.entries(source.data)) {
      if (bucket.startsWith('icons/')) for (const item of items) icons.add(item.id);
      if (/^(styles|variables)\//.test(bucket)) {
        for (const item of items) tokens.set(item.id, item.name);
      }
      if (!/^(components|patterns)\//.test(bucket)) continue;
      for (const item of items) {
        const path = [page, ...(item.parents ?? []), item.id];
        if (path.some(id => exclude.includes(id)) || (allow.length && !path.some(id => allow.includes(id)))) {
          blocked.add(item.id);
        } else assets.set(item.id, { id: item.id, name: item.name, page, examples: [] });
      }
    }
  }

  const blocks = new Map();
  const missing = [];
  const outside = new Set();
  let instances = 0;
  let iconCount = 0;
  let unknown = 0;
  for (const screen of refs.screens) {
    const source = index.sources['usage:' + screen.pageId];
    const rows = Object.entries(source?.data ?? {})
      .filter(([key]) => key.replace(/[ab]+$/, '') === 'usage/' + screen.id)
      .sort(([a],[b]) => a.localeCompare(b)).flatMap(([, group]) => group);
    if (!rows.length || rows[0].id !== screen.id) {
      missing.push(screen.id);
      continue;
    }
    for (const row of rows) {
      if (row.component || row.missing) {
        instances++;
        if (icons.has(row.component)) {
          iconCount++;
          continue;
        }
        const entry = assets.get(row.component);
        if (!entry) {
          if (!blocked.has(row.component)) {
            unknown++;
            if (row.component) outside.add(row.component);
          }
          continue;
        }
        entry.examples.push({ row, screen });
        for (let b = blocks.get(row.parent); b; b = blocks.get(b.parent)) {
          b.components[entry.id] = (b.components[entry.id] ?? 0) + 1;
        }
      } else {
        const block = { ...row, screen: screen.id, device: screen.device, context: screen.context,
          components: {} };
        if (row.token) block.gapName = tokens.get(row.token);
        if (row.styles) block.styles = row.styles.map(id => tokens.get(id) ?? id);
        blocks.set(row.id, block);
      }
    }
  }
  // Смена названия сценария или устройства не меняет дерево Figma.
  const stale = missing.length > 0 || (refs.screens.length > 0 &&
    JSON.stringify(refs.exclude) !== JSON.stringify(index.references?.exclude));
  function ready() {
    if (stale) throw new Error('Изменились эталоны. Выполни сверку usage');
  }

  function patterns(query, device, start = 0) {
    ready();
    const term = norm(query);
    if (!term || !Number.isSafeInteger(start) || start < 0) throw new Error('Проверь блок и смещение');
    const hits = [...blocks.values()].filter(b => matches(device, b.device) &&
      (b.id === query || norm(b.name).includes(term)));
    return { total: hits.length, matches: hits.slice(start, start + 4).map(block => ({
      ...block, children: [...blocks.values()].filter(b => b.parent === block.id).slice(0, 12)
        .map(({id, name, layout, w, h, gap, styles}) => ({id, name, layout, w, h, gap, styles})),
      components: Object.entries(block.components).slice(0, 12).map(([id, count]) =>
        ({ id, name: assets.get(id)?.name, count }))
    })) };
  }

  function rankExample({ row, screen }, context, device) {
    let local = norm(screen.context) === norm(context);
    for (let b = blocks.get(row.parent); b && !local; b = blocks.get(b.parent)) {
      local = norm(b.name) === norm(context);
    }
    return (local ? 4 : 2) + Number(matches(device, screen.device));
  }

  function pick(query, context, device) {
    ready();
    const term = norm(query);
    if (!term) throw new Error('Укажи компонент или роль');
    if (blocked.has(query)) throw new Error('Компонент исключён из проекта: ' + query);
    const rules = choices.filter(c => norm(c.query) === term &&
      matches(c.context, context) && matches(c.device, device));
    const priority = c => Number(!!c.context) * 2 + Number(!!c.device);
    rules.sort((a,b) => priority(b) - priority(a));
    const rule = rules[0];
    if (rules.length > 1 && priority(rule) === priority(rules[1])) {
      throw new Error('Конфликт сохранённых решений для ' + query);
    }
    const all = [...assets.values()];
    let list;
    if (rule) {
      if (!assets.has(rule.component)) throw new Error('Сохранённый компонент недоступен: ' + rule.component);
      list = [assets.get(rule.component)];
    } else {
      const byId = assets.get(query);
      const exact = all.filter(a => norm(a.name) === term);
      list = byId ? [byId] : exact.length ? [...new Set([...exact, ...relatedComponents(all, exact[0])])] :
        all.filter(a => norm(a.name).includes(term));
    }
    const candidates = list.map(a => {
      const examples = a.examples.map(e => ({ ...e, rank: rankExample(e, context, device) }))
        .sort((a,b) => b.rank - a.rank);
      const best = rule?.referenceId ? examples.find(e => e.row.id === rule.referenceId) : examples[0];
      if (rule?.referenceId && !best) throw new Error('Проверь образец решения ' + rule.referenceId);
      const parent = blocks.get(best?.row.parent);
      return {
        component: a.id, name: a.name, page: a.page, count: examples.length,
        rank: rule ? 6 : best?.rank ?? (allow.length ? 1 : 0),
        referenceId: best?.row.id, screen: best?.screen.id, device: best?.screen.device,
        context: best?.screen.context, parent: parent?.id, gap: parent?.gap, gapName: parent?.gapName,
        props: best?.row.props, edited: best?.row.edited, size: best?.row.size,
        variants: [...new Set(examples.map(e => e.row.variant))].slice(0, 8)
      };
    }).sort((a,b) => b.rank - a.rank || b.count - a.count);
    const top = candidates[0];
    if (!top) return { status: 'missing', query };
    if (candidates[1]?.rank === top.rank || !top.rank) {
      return { status: top.rank ? 'ask' : 'review', query, total: candidates.length,
        candidates: candidates.slice(0, 4) };
    }
    const reason = rule ? 'decision' : top.rank >= 4 ? 'context' : top.rank >= 2 ? 'screen' : 'allowed';
    return { status: 'selected', reason, ...top };
  }

  function resolve(node) {
    const hit = pick(node.use, node.context, node.device);
    if (hit.status !== 'selected') {
      throw new Error('Уточни выбор ' + node.use + ': ' + JSON.stringify(hit));
    }
    node.component = hit.component;
    if (hit.referenceId) node.referenceId = hit.referenceId;
    for (const key of ['use','context','device']) delete node[key];
  }

  // Сигнал для ревью, а не требование заменить редкий компонент.
  function alternatives() {
    if (stale) return {};
    const result = {};
    const used = [...assets.values()].filter(a => a.examples.length);
    for (const asset of assets.values()) {
      if (asset.examples.length || choices.some(c => c.component === asset.id)) continue;
      const related = relatedComponents(used, asset);
      if (related.length === 1) {
        const [other] = related;
        result[asset.id] = { component: other.id, referenceId: other.examples[0].row.id };
      }
    }
    return result;
  }

  const active = [...assets.values()].filter(a => a.examples.length).length;
  return { pick, patterns, resolve, alternatives, blocked, summary: {
    screens: refs.screens, stale, missing, blocks: blocks.size, instances, icons: iconCount, unknown, active,
    outside: [...outside].slice(0, 10),
    available: assets.size, decisions: choices.length,
    examples: [...assets.values()].filter(a => a.examples.length).sort((a,b) => b.examples.length - a.examples.length)
      .slice(0, 12).map(a => ({ id: a.id, name: a.name, count: a.examples.length }))
  } };
}
