// Выполняется в functions.exec. Ограничиваем вывод до передачи в чат.
async function runFigma(tools, { project, fileKey, sessionId, pageId, ids, plan, action = 'audit' }) {
  if (!project || !sessionId || !/^[a-zA-Z0-9_-]+$/.test(fileKey ?? '') ||
      !['audit', 'check', 'apply'].includes(action)) throw new Error('Проверь параметры операции');
  const args = action === 'audit'
    ? ['audit', project, fileKey, pageId, ids?.join(',')]
    : ['build', project, fileKey, plan, action];
  if (args.some(arg => !arg || typeof arg !== 'string')) throw new Error('Нужны цель или план');
  const quoted = args.map(arg => "'" + arg.replaceAll("'", "''") + "'");
  const local = await tools.exec_command({
    cmd: 'node skills/figma-design-system/cache.mjs ' + quoted.join(' '),
    max_output_tokens: 80000
  });
  if (local.exit_code !== 0) throw new Error(local.output);
  const job = JSON.parse(local.output);
  if (job.fileKey !== fileKey || job.action !== action) throw new Error('Проверь файл и режим');
  const response = await tools.mcp__codex_apps__figma_use_figma({
    fileKey, sessionId, code: job.code, skillNames: 'figma-use,figma-generate-design',
    description: action === 'audit' ? 'Проверить макет и привязки' :
      action === 'check' ? 'Проверить план без записи' : 'Применить план и проверить результат'
  });
  if (response.isError) return { error: response.content, retry: response.structuredContent };
  const raw = response.content[0]?.text;
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    return { error: raw?.slice(0, 500), verifyBeforeRetry: true };
  }
  if (result.quality?.references) {
    result.quality = compareCatalog(result.quality, job.catalog, result.localComponents);
  }
  const bytes = text => encodeURIComponent(text).replace(/%[0-9A-F]{2}/g, '_').length;
  return { ...result, usage: { calls: 1, codeBytes: bytes(job.code), responseBytes: bytes(raw) } };
}

function compareCatalog(quality, catalog, localComponents = []) {
  const { references, modes, ...summary } = quality;
  const known = new Set([...catalog.ids, ...localComponents.map(component => component.id)]);
  const blocked = new Set(catalog.blocked);
  const raw = new Set(catalog.primitives);
  const issues = [];
  const review = [];
  for (const [id, node, field] of references) {
    if (field === 'component' && catalog.alternatives?.[id]) {
      review.push({ node, actual: id, ...catalog.alternatives[id] });
    }
    if (field === 'component' && blocked.has(id)) issues.push(['excludedComponent', node, id]);
    else if (!known.has(id)) issues.push(['outsideIndex', node, field, id]);
    else if (field === 'color' && raw.has(id)) issues.push(['primitiveColor', node, id]);
  }
  const applied = [];
  for (const [collection, mode, node] of modes) {
    const names = catalog.modes[collection + '/' + mode];
    if (names) applied.push([node, ...names]);
    else issues.push(['unknownMode', node, collection, mode]);
  }
  return {
    ...summary, checkedRefs: references.length, modes: applied, revision: catalog.revision,
    systemIssues: issues.length, systemExamples: issues.slice(0, 10),
    ...(review.length ? { componentReview: review.slice(0, 10) } : {})
  };
}
