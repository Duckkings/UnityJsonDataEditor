import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createTemplatePersistenceModule } from '../src/services/template-persistence.js';
import {
  collectDuplicateIdInfo, computeExpectedIndexValue, formatIndexCell, isEnumTemplate,
  parseIndexDataCell, parseIndexTypeCell, resolveIndexFieldMeta,
} from '../src/domain/index-enum-validation.js';
import { createCsvServiceModule } from '../src/services/csv-service.js';
import { createSheetModeModule } from '../src/ui/sheet-mode.js';
import { normalizeTemplateParameterIndexes, populateMissingIndexFields } from '../src/domain/template-normalizer.js';
import { collectListTypeViolations } from '../src/domain/editor-actions.js';
import { getListElementTypeForParam } from '../src/core/form-and-reference.js';
import { createWorkspaceStorageModule } from '../src/services/workspace-storage.js';

const sample = () => ({ name: 'actor', parameters: [{ name: 'health', type: 'int' }], instances: [{ id: 1, name: 'test', payload: { health: 10 } }] });

function harness(mode = 'godot', initial = [sample()]) {
  const files = new Map(initial.map(t => [`${t.name}.json`, JSON.stringify(t)]));
  files.set('manifest.json', '[]');
  const events = [];
  const messages = [];
  const scripts = { kind: 'scripts' };
  const data = {
    async removeEntry(name) {
      if (!files.delete(name)) throw Object.assign(new Error(name), { name: 'NotFoundError' });
    },
    async *values() {
      for (const [name, value] of files) yield { kind: 'file', name, getFile: async () => ({ text: async () => value }) };
    },
  };
  const appState = {
    templates: [], directoryHandle: {}, dataEntityHandle: data, csharpHandle: scripts,
    templateUidState: { counter: 0 }, pendingTemplateDeletions: new Map(), lastSavedStructureSnapshot: new Map(),
  };
  const context = {
    appState, isUnityMode: () => mode === 'unity', isGodotMode: () => mode === 'godot',
    isEnumTemplate, collectDuplicateIdInfo,
    collectListTypeViolations: t => collectListTypeViolations(t, { getListElementTypeForParam }),
    ensureTemplateUid: t => t.__uid ||= `t${++appState.templateUidState.counter}`,
    captureCurrentStructureSnapshot: () => new Map(appState.templates.map(t => [t.__uid, t.name])),
    ensureSubFolders: async options => events.push(['folders', options]),
    resolveScriptOutputRootHandle: async () => ({ getDirectoryHandle: async () => scripts }),
    ensureModelStruct: async () => events.push(['model']),
    cleanConflictingEngineArtifacts: async () => events.push(['cleanup']),
    ensureEngineGenerationConsent: async () => { events.push(['consent']); return true; },
    writeTextFile: async (handle, name, value) => { events.push(['write', handle === data ? 'data' : 'script', name]); if (handle === data) files.set(name, value); },
    readTextFileIfExists: async (handle, name) => handle === data ? (files.get(name) ?? null) : null,
    deleteDataEntityFileIfExists: async name => { events.push(['deleteData', name]); files.delete(name); },
    deleteCSharpFileIfExists: async name => events.push(['deleteScript', name]),
    moveTemplateJsonToTrash: async name => { events.push(['trash', name]); files.delete(`${name}.json`); return { moved: true }; },
    generateCSContent: t => `class ${t.name} {}`,
    generateEnumCSFiles: async () => events.push(['enumGenerator']),
    generateRuntimeLoaderArtifacts: async () => events.push(['loaderGenerator']),
    generateUECppStructuresForCurrentTemplates: async () => { events.push(['ueGenerator']); return {}; },
    showMessage: value => messages.push(value),
  };
  return { files, events, messages, appState, context, create: () => createTemplatePersistenceModule(context) };
}

test('JSON-only save rejects a stale generation request, including cleanup', async () => {
  const h = harness('json');
  h.appState.currentEngineMode = 'json';
  const mod = h.create();
  await mod.loadAllTemplates();
  h.events.length = 0;
  h.appState.templates[0].instances[0].payload.health = 15;
  await mod.saveAll({ refreshScripts: true });
  assert.equal(JSON.parse(h.files.get('actor.json')).instances[0].payload.health, 15);
  assert.ok(h.events.some(e => e[0] === 'folders' && e[1].dataOnly));
  assert.ok(h.events.every(([op, kind]) => op === 'folders' || (op === 'write' && kind === 'data')));
});

for (const mode of ['unity', 'godot', 'ue', 'json']) {
  test(`${mode}: data-only writes all data and never touches scripts`, async () => {
    const h = harness(mode, [sample(), { name: 'enum', parameters: [], instances: [] }]);
    const mod = h.create(); await mod.loadAllTemplates(); h.events.length = 0;
    h.appState.templates.find(t => t.name === 'actor').instances[0].payload.health = 20;
    await mod.saveAll();
    assert.equal(JSON.parse(h.files.get('actor.json')).instances[0].payload.health, 20);
    assert.ok(h.files.has('enum.json'));
    assert.equal(mod.hasUnsavedTemplateChanges(), false);
    assert.ok(h.events.every(e => ['write', 'folders'].includes(e[0])));
    assert.ok(h.events.filter(e => e[0] === 'folders').every(e => e[1].dataOnly));
    assert.ok(h.events.filter(e => e[0] === 'write').every(e => e[1] === 'data'));
    await mod.saveAll(); assert.match(h.messages.at(-1), /已保存数据/);
  });
}

for (const invalid of ['duplicate', 'list', 'name']) {
  test(`invalid ${invalid}: blocks entire save with zero writes`, async () => {
    const h = harness(); const mod = h.create(); await mod.loadAllTemplates(); h.events.length = 0;
    const t = h.appState.templates[0];
    if (invalid === 'duplicate') t.instances.push(structuredClone(t.instances[0]));
    if (invalid === 'list') { t.parameters = [{ name: 'values', type: 'list', elementType: 'int' }]; t.instances[0].payload.values = ['invalid']; }
    if (invalid === 'name') t.name = 'manifest';
    await mod.saveAll({ refreshScripts: true });
    assert.equal(h.events.length, 0);
    assert.match(h.messages.at(-1), /保存失败/);
  });
}

for (const change of ['edit', 'add', 'delete']) {
  test(`external ${change}: prevents overwriting disk`, async () => {
    const h = harness(); const mod = h.create(); await mod.loadAllTemplates(); h.events.length = 0;
    if (change === 'edit') h.files.set('actor.json', 'external');
    if (change === 'add') h.files.set('new.json', '{}');
    if (change === 'delete') h.files.delete('actor.json');
    const before = [...h.files]; await mod.saveAll({ refreshScripts: true });
    assert.deepEqual([...h.files], before); assert.equal(h.events.length, 0);
    assert.match(h.messages.at(-1), /外部修改/);
  });
}

test('data-only deletion preserves scripts and updates manifest', async () => {
  const h = harness(); const mod = h.create(); await mod.loadAllTemplates(); h.events.length = 0;
  h.appState.templates.length = 0; h.appState.pendingTemplateDeletions.set('actor', {});
  await mod.saveAll(); assert.ok(!h.files.has('actor.json'));
  assert.equal(h.files.get('manifest.json'), '[]'); assert.ok(!h.events.some(e => e[0] === 'deleteScript'));
});

for (const answer of ['2', '3', '1']) {
  test(`C# prompt ${answer}: respects data-only, cancel, or generate`, async () => {
    const h = harness(); const mod = h.create(); await mod.loadAllTemplates(); h.events.length = 0;
    globalThis.prompt = () => answer;
    await mod.saveAll({ refreshScripts: true });
    if (answer === '3') assert.ok(h.events.every(e => ['consent', 'folders'].includes(e[0])));
    if (answer === '2') assert.ok(!h.events.some(e => /Generator|cleanup|model|deleteScript/.test(e[0]) || (e[0] === 'write' && e[1] === 'script')));
    if (answer === '1') { assert.ok(h.events.some(e => e[0] === 'loaderGenerator')); assert.ok(h.events.some(e => e[0] === 'write' && e[1] === 'script')); }
  });
}

test('UE withScripts invokes generation', async () => {
  const h = harness('ue'); const mod = h.create(); await mod.loadAllTemplates();
  await mod.saveAll({ refreshScripts: true }); assert.ok(h.events.some(e => e[0] === 'ueGenerator'));
});

test('invalid loaded JSON blocks saving remaining templates', async () => {
  const h = harness(); h.files.set('broken.json', '{'); const mod = h.create(); await mod.loadAllTemplates(); h.events.length = 0;
  await mod.saveAll(); assert.equal(h.events.length, 0); assert.match(h.messages.at(-1), /异常文件/);
});

test('sheet validation failure aborts before writes', async () => {
  const h = harness(); h.context.commitActiveSheetEdits = () => ({ ok: false }); const mod = h.create();
  await mod.loadAllTemplates(); h.events.length = 0; await mod.saveAll(); assert.equal(h.events.length, 0);
});

test('write failure remains dirty and permits retry', async () => {
  const h = harness(); const original = h.context.writeTextFile; let fail = true;
  h.context.writeTextFile = async (...args) => { if (fail) throw new Error('disk full'); return original(...args); };
  const mod = h.create(); await mod.loadAllTemplates(); h.appState.templates[0].instances[0].payload.health = 25;
  await mod.saveAll(); assert.equal(mod.hasUnsavedTemplateChanges(), true); assert.match(h.messages.at(-1), /disk full/);
  fail = false; await mod.saveAll(); assert.equal(mod.hasUnsavedTemplateChanges(), false);
});

test('simultaneous saves do not overlap', async () => {
  const h = harness(); let release; const gate = new Promise(r => release = r);
  h.context.ensureSubFolders = async () => gate;
  const mod = h.create(); await mod.loadAllTemplates();
  h.appState.templates[0].instances[0].payload.health = 11;
  const first = mod.saveAll(); const second = mod.saveAll(); await second;
  assert.match(h.messages.at(-1), /正在保存/); release(); await first;
  assert.equal(h.events.filter(e => e[0] === 'write' && e[2] === 'actor.json').length, 1);
});

test('storage data-only setup creates no script directories; missing write handle fails', async () => {
  const directories = [];
  const root = { getDirectoryHandle: async name => { directories.push(name); return root; } };
  const storage = createWorkspaceStorageModule({ appState: { directoryHandle: root, TRASH_FOLDER_NAME: 'toilet' } });
  await storage.ensureSubFolders({ dataOnly: true });
  assert.deepEqual(directories, ['dataEntity', 'toilet']);
  await assert.rejects(storage.writeTextFile(null, 'test.json', '{}'), /目录不可用/);
});

test('standalone settings JSON remains unchanged', async () => {
  const h = harness(); h.files.set('settings.json', '{"WidthMeters":0.8}');
  const mod = h.create(); await mod.loadAllTemplates(); await mod.saveAll();
  assert.equal(h.files.get('settings.json'), '{"WidthMeters":0.8}'); assert.match(h.messages.at(-1), /已保存数据/);
});

test('late external edit is caught immediately before its file write', async () => {
  const h = harness(); h.context.ensureSubFolders = async () => h.files.set('actor.json', 'late external');
  const mod = h.create(); await mod.loadAllTemplates(); await mod.saveAll();
  assert.equal(h.files.get('actor.json'), 'late external'); assert.match(h.messages.at(-1), /外部修改/);
});

test('partial data write failure preserves dirty state and allows retry', async () => {
  const h = harness(); const original = h.context.writeTextFile; let fail = true;
  h.context.writeTextFile = async (...args) => {
    if (args[1] === 'manifest.json' && fail) throw new Error('manifest write failed');
    return original(...args);
  };
  const mod = h.create(); await mod.loadAllTemplates(); h.appState.templates[0].instances[0].payload.health = 30;
  await mod.saveAll(); assert.equal(JSON.parse(h.files.get('actor.json')).instances[0].payload.health, 30);
  assert.equal(mod.hasUnsavedTemplateChanges(), true);
  fail = false; await mod.saveAll(); assert.equal(mod.hasUnsavedTemplateChanges(), false);
});

test('edits during asynchronous write remain marked unsaved', async () => {
  const h = harness(); const original = h.context.writeTextFile;
  h.context.writeTextFile = async (...args) => {
    await original(...args);
    if (args[1] === 'actor.json') h.appState.templates[0].instances[0].payload.health = 99;
  };
  const mod = h.create(); await mod.loadAllTemplates();
  h.appState.templates[0].instances[0].payload.health = 11;
  await mod.saveAll();
  assert.equal(JSON.parse(h.files.get('actor.json')).instances[0].payload.health, 11);
  assert.equal(mod.hasUnsavedTemplateChanges(), true);
});

test('dirty tables: writes only the edited table, keeps untouched bytes, and clears flags', async () => {
  const h = harness('godot', [sample(), { ...sample(), name: 'weapon' }]);
  const mod = h.create(); await mod.loadAllTemplates(); await mod.saveAll();
  const untouched = h.files.get('weapon.json'); h.events.length = 0;
  assert.deepEqual(mod.getDirtyTemplateNames(), []);
  h.appState.templates[0].instances[0].payload.health = 42;
  assert.deepEqual(mod.getDirtyTemplateNames(), ['actor']);
  await mod.saveAll();
  assert.deepEqual(h.events.filter(e => e[0] === 'write' && e[2].endsWith('.json')).map(e => e[2]), ['actor.json']);
  assert.equal(h.files.get('weapon.json'), untouched);
  assert.deepEqual(mod.getDirtyTemplateNames(), []);
  h.events.length = 0; await mod.saveAll();
  assert.equal(h.events.filter(e => e[0] === 'write' && e[2].endsWith('.json')).length, 0);
});

test('dirty tables: reverting an edit clears dirty; new, renamed and enum tables persist', async () => {
  const h = harness('godot', [sample(), { name: 'enum', parameters: [], instances: [] }]);
  const mod = h.create(); await mod.loadAllTemplates();
  const actor = h.appState.templates[0];
  actor.instances[0].payload.health = 12; assert.deepEqual(mod.getDirtyTemplateNames(), ['actor']);
  actor.instances[0].payload.health = 10; assert.deepEqual(mod.getDirtyTemplateNames(), []);
  actor.name = 'renamed'; h.appState.pendingTemplateDeletions.set('actor', {});
  h.appState.templates.push({ ...sample(), name: 'newTable' });
  h.appState.templates.find(t => t.name === 'enum').parameters.push({ name: 'types', type: 'string' });
  assert.deepEqual(new Set(mod.getDirtyTemplateNames()), new Set(['renamed', 'newTable', 'enum']));
  await mod.saveAll();
  assert.equal(h.files.has('actor.json'), false);
  for (const name of ['renamed', 'newTable', 'enum']) assert.ok(h.files.has(`${name}.json`));
  assert.deepEqual(mod.getDirtyTemplateNames(), []);
});

test('success is reported only after unlock; unlock failure retains dirty and retry works', async () => {
  const h = harness(); const remove = h.appState.dataEntityHandle.removeEntry; let fail = true;
  h.appState.dataEntityHandle.removeEntry = async name => {
    assert.ok(!h.messages.some(m => m.startsWith('已保存数据')));
    if (fail) throw new Error('save lock busy');
    return remove(name);
  };
  const busy = []; h.context.setSaveBusy = value => busy.push(value);
  const mod = h.create(); await mod.loadAllTemplates();
  h.appState.templates[0].instances[0].payload.health = 55;
  await mod.saveAll();
  assert.match(h.messages.at(-1), /保存失败.*save lock busy/);
  assert.ok(h.files.has('.data-save-in-progress'));
  assert.deepEqual(mod.getDirtyTemplateNames(), ['actor']);
  assert.ok(mod.hasUnsavedTemplateChanges());
  fail = false; await mod.saveAll();
  assert.ok(!h.files.has('.data-save-in-progress'));
  assert.deepEqual(mod.getDirtyTemplateNames(), []);
  assert.match(h.messages.at(-1), /^已保存数据/);
  assert.deepEqual(busy, [true, false, true, false]);
});

test('focused form value commits before dirty detection and validation', async () => {
  const h = harness();
  h.context.commitActiveFormEdits = () => { h.appState.templates[0].instances[0].payload.health = 88; };
  const mod = h.create(); await mod.loadAllTemplates(); await mod.saveAll();
  assert.equal(JSON.parse(h.files.get('actor.json')).instances[0].payload.health, 88);
  assert.deepEqual(mod.getDirtyTemplateNames(), []);
});

test('new saved tables become disk-backed; enum deletion clears its cached fallback', async () => {
  const h = harness('godot', [sample(), { name: 'enum', parameters: [], instances: [] }]);
  let cacheCleared = false; h.context.clearEnumTemplateCache = async () => { cacheCleared = true; };
  const mod = h.create(); await mod.loadAllTemplates();
  const added = { ...sample(), name: 'newTable' }; h.appState.templates.push(added);
  await mod.saveAll(); assert.equal(added.__fromDisk, true);
  h.appState.templates = h.appState.templates.filter(tpl => tpl.name !== 'enum');
  h.appState.pendingTemplateDeletions.set('enum', {});
  await mod.saveAll(); assert.equal(cacheCleared, true); assert.equal(h.files.has('enum.json'), false);
});

test('later table edits during save use the frozen batch and remain dirty', async () => {
  const h = harness('godot', [sample(), { ...sample(), name: 'weapon' }]);
  const original = h.context.writeTextFile;
  h.context.writeTextFile = async (...args) => {
    await original(...args);
    if (args[1] === 'actor.json') h.appState.templates[1].instances[0].payload.health = 99;
  };
  const mod = h.create(); await mod.loadAllTemplates();
  for (const tpl of h.appState.templates) tpl.instances[0].payload.health = 20;
  await mod.saveAll();
  assert.equal(JSON.parse(h.files.get('weapon.json')).instances[0].payload.health, 20);
  assert.deepEqual(mod.getDirtyTemplateNames(), ['weapon']);
  assert.match(h.messages.at(-1), /有新修改/);
});

function editGrid(t, h, templateName, edit) {
  t.mock.method(globalThis, 'setTimeout', () => {});
  globalThis.document = { getElementById: () => null };
  globalThis.window = {};
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const csv = createCsvServiceModule({
    appState: h.appState, isEnumTemplatePure: isEnumTemplate,
    computeExpectedIndexValuePure: computeExpectedIndexValue,
    formatIndexCellPure: formatIndexCell, parseIndexDataCellPure: parseIndexDataCell,
    parseIndexTypeCellPure: parseIndexTypeCell, resolveIndexFieldMetaPure: resolveIndexFieldMeta,
  });
  const index = h.appState.templates.findIndex(tpl => tpl.name === templateName);
  const tpl = h.appState.templates[index];
  const rows = csv.buildCsvRowsForTemplate(tpl, tpl.instances);
  edit(rows);
  const sheet = createSheetModeModule({
    ...h.context, ...csv, isSheetModeActive: () => true,
    refreshTemplates: () => {}, refreshInstances: () => {}, refreshParams: () => {},
  });
  Object.assign(h.appState, {
    sheetRenderedTemplateIndex: index, sheetModeDirty: true,
    sheetRenderedSheetIds: new Map([[index, tpl.__uid]]),
    sheetTemplateValidation: new Map(), sheetActiveTemplateIndex: -1,
    selectedInstances: new Set(), currentInstanceIndex: 0,
  });
  window.luckysheet = { getluckysheetfile: () => [
    sheet.buildLuckysheetSheetFromRows(rows, tpl.name, { index: tpl.__uid }),
  ] };
  return sheet.commitActiveSheetEdits;
}

test('spreadsheet saves changed cells without materializing sparse rows or losing field metadata', async t => {
  const table = sample();
  table.indexField = 'name';
  table.parameters.push({ name: 'enabled', type: 'bool' }, { name: 'steps', type: 'list', elementType: 'float' });
  table.instances[0].payload.steps = [0.25];
  table.instances[0].payload.extra = { keep: true };
  const h = harness('godot', [table]);
  const manifest = '[{"path":"actor.json","template":"actor"}]\n';
  h.files.set('manifest.json', manifest);
  let commit;
  h.context.commitActiveSheetEdits = () => commit();
  const mod = h.create(); await mod.loadAllTemplates();
  commit = editGrid(t, h, 'actor', rows => {
    rows[2][rows[0].indexOf('health')] = '42';
    rows[2][rows[0].indexOf('name')] = 'renamed';
  });
  await mod.saveAll();
  assert.match(h.messages.at(-1), /^已保存数据/);
  table.instances[0].name = 'renamed';
  Object.assign(table.instances[0].payload, { name: 'renamed', index: 'renamed', health: 42 });
  assert.deepEqual(JSON.parse(h.files.get('actor.json')), table);
  assert.equal(h.files.get('manifest.json'), manifest);
});

if (process.env.PAS_DATA_DIR) {
  test('PAS tables: safe spreadsheet camera edit through the data-only save path', async t => {
    const h = harness('godot', []);
    h.context.normalizeTemplateParameterIndexes = normalizeTemplateParameterIndexes;
    h.context.populateMissingIndexFields = populateMissingIndexFields;
    let commit;
    h.context.commitActiveSheetEdits = () => commit();
    for (const name of await readdir(process.env.PAS_DATA_DIR)) {
      if (name.endsWith('.json')) h.files.set(name, await readFile(`${process.env.PAS_DATA_DIR}/${name}`, 'utf8'));
    }
    const original = new Map(h.files);
    const fileName = 'testArenaCameraConfig.json';
    const expected = JSON.parse(original.get(fileName));
    const expectedNormal = expected.instances.find(row => row.name === 'testmech_normal');
    expectedNormal.payload.cameraTargetY -= 0.375;
    const mod = h.create(); await mod.loadAllTemplates();
    commit = editGrid(t, h, expected.name, rows => {
      const normal = rows.slice(2).find(row => row[3] === 'testmech_normal');
      normal[rows[0].indexOf('cameraTargetY')] = String(expectedNormal.payload.cameraTargetY);
    });
    h.events.length = 0;
    await mod.saveAll();
    assert.match(h.messages.at(-1), /^已保存数据/);
    assert.deepEqual(JSON.parse(h.files.get(fileName)), expected);
    assert.deepEqual([...h.files.keys()], [...original.keys()]);
    const changed = [...original].filter(([name, bytes]) => h.files.get(name) !== bytes).map(([name]) => name);
    assert.deepEqual(changed, [fileName]);
    assert.ok(h.events.every(event => event[0] !== 'write' || event[1] === 'data'));
    console.log(`PAS audited ${original.size} JSON files; only the camera table changed in memory.`);
  });
}

test('JSON-only trash restore never calls a script or cleanup operation', async () => {
  const h = harness('json', []);
  h.appState.currentEngineMode = 'json';
  h.appState.selectedTemplates = new Set();
  h.appState.selectedInstances = new Set();
  h.appState.selectedParams = new Set();
  h.context.ensureTrashDirectory = async () => ({
    getFileHandle: async () => ({ getFile: async () => ({ text: async () => JSON.stringify(sample()) }) }),
  });
  const mod = h.create();
  await mod.restoreTemplateFromTrash('actor');
  assert.ok(h.files.has('actor.json'));
  assert.match(h.files.get('manifest.json'), /actor.json/);
  assert.ok(h.events.every(([op, kind]) => op === 'folders' || (op === 'write' && kind === 'data')));
});
