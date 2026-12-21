// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import AdmZip from 'adm-zip';
import { ensureModDependencies } from './modDependencyService';
import { Artifact, DependencySources } from './modDependencySources';
import { detectModRuntime, matches, Mod, readMods, Requirement, Runtime } from './modMetadata';

function forge(id: string, version: string, deps: Record<string, string> = {}, extras: Record<string, Buffer | string> = {}) {
  const zip = new AdmZip();
  zip.addFile('META-INF/mods.toml', Buffer.from(`modLoader="javafml"\nloaderVersion="[47,)"\nlicense="test"\n[[mods]]\nmodId="${id}"\nversion="${version}"\n` + Object.entries(deps).map(([id2, range]) => `[[dependencies.${id}]]\nmodId="${id2}"\nmandatory=true\nversionRange="${range}"\nside="BOTH"\n`).join('')));
  for (const [name, data] of Object.entries(extras)) zip.addFile(name, Buffer.from(data));
  return zip.toBuffer();
}
function neoforge(id: string, deps: Record<string, string> = {}) {
  const zip = new AdmZip();
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from(`[[mods]]
modId="${id}"
version="1"
` + Object.entries(deps).map(([dependency, range]) => `[[dependencies.${id}]]
modId="${dependency}"
type="required"
versionRange="${range}"
`).join('')));
  return zip.toBuffer();
}
function fabric(id: string, version: string, deps: Record<string, any> = {}, extra: Record<string, any> = {}, files: Record<string, Buffer> = {}) {
  const zip = new AdmZip();
  zip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id, version, depends: deps, ...extra })));
  for (const [name, data] of Object.entries(files)) zip.addFile(name, data);
  return zip.toBuffer();
}
function connector(version = '1.0.0-beta.46+1.20.1', deps: Record<string, string> = {}) {
  const zip = new AdmZip();
  const payload = `META-INF/jarjar/Connector-${version}-mod.jar`;
  // Match the publisher's wrapper, including a folded manifest attribute and
  // a primary payload which does not appear in jarjar/metadata.json.
  zip.addFile('META-INF/MANIFEST.MF', Buffer.from(`Manifest-Version: 1.0\r\nEmbedded-Dependencies-Mod: ${payload.slice(0, 40)}\r\n ${payload.slice(40)}\r\n\r\n`));
  zip.addFile(payload, forge('connectormod', '${file.jarVersion}', { forge: '[47,)', minecraft: '[1.20.1,1.21)', ...deps }, {
    'META-INF/MANIFEST.MF': `Manifest-Version: 1.0\r\nImplementation-Version: ${version}\r\n\r\n`,
    'META-INF/jarjar/metadata.json': JSON.stringify({ jars: [{ path: 'META-INF/jarjar/bundled.jar' }] }),
    'META-INF/jarjar/bundled.jar': forge('connector_bundled', '1.0'),
  }));
  return zip.toBuffer();
}
function universalNecronomicon() {
  const zip = new AdmZip(forge('necronomicon', '1.6.0', { forge: '*' }));
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from('modLoader="javafml"\nloaderVersion="*"\n[[mods]]\nmodId="necronomicon"\nversion="1.6.0"\n[[dependencies.necronomicon]]\nmodId="neoforge"\nmandatory=true\nversionRange="*"\n'));
  zip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'necronomicon', version: '1.6.0', depends: { fabric: '*', fabricloader: '>=0.15.0' } })));
  return zip.toBuffer();
}
async function pack(t: any, jars: Record<string, Buffer>, vars = 'MINECRAFT_VERSION=1.20.1\nMODLOADER=Forge\nMODLOADER_VERSION=47.4.18\n') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-dash-deps-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'mods'));
  if (vars) await fs.writeFile(path.join(root, 'variables.txt'), vars);
  for (const [name, data] of Object.entries(jars)) await fs.writeFile(path.join(root, 'mods', name), data);
  return root;
}
class Fixtures extends DependencySources {
  requested: string[] = [];
  constructor(private jars: Record<string, Buffer[]>) { super(); }
  override async *candidates(req: Requirement, _runtime: Runtime, _parents: Mod[]) {
    this.requested.push(req.id);
    for (let i = 0; i < (this.jars[req.id]?.length ?? 0); i++) yield { filename: `${req.id}-${i}.jar`, url: `https://cdn.modrinth.com/${req.id}/${i}`, hashes: {}, source: 'fixture' };
  }
  override async download(a: Artifact) {
    const [id, index] = new URL(a.url).pathname.slice(1).split('/');
    return this.jars[id][Number(index)];
  }
}

// adm-zip's writer replaces existing entries. Rename an equal-length placeholder
// in both ZIP headers to reproduce the duplicate resources in shaded mod JARs.
function duplicateEntry(jar: Buffer, name: string, content: Buffer | string): Buffer {
  const zip = new AdmZip(jar);
  const placeholder = name.slice(0, -1) + '~';
  zip.addFile(placeholder, Buffer.from(content));
  const result = zip.toBuffer();
  const from = Buffer.from(placeholder), to = Buffer.from(name);
  for (let offset = result.indexOf(from); offset !== -1; offset = result.indexOf(from, offset + to.length)) to.copy(result, offset);
  return result;
}

test('ATM10-style duplicate licenses do not block NeoForge dependency inspection or alter jars', async t => {
  const zip = new AdmZip();
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from('[[mods]]\nmodId="ars_nouveau"\nversion="5.13.3"\n[[dependencies.ars_nouveau]]\nmodId="library"\ntype="required"\nversionRange="[1,)"\n'));
  zip.addFile('META-INF/LICENSE.txt', Buffer.from('First license'));
  const jar = duplicateEntry(zip.toBuffer(), 'META-INF/LICENSE.txt', 'Second license');
  assert.throws(() => new AdmZip(jar).getEntries(), /Duplicate entry name/);
  const mods = readMods(jar, 'ars_nouveau-1.21.1-5.13.3.jar', 'neoforge');
  assert.equal(mods[0].id, 'ars_nouveau');
  assert.equal(mods[0].requirements[0].id, 'library');
  const root = await pack(t, { 'ars_nouveau.jar': jar }, 'MINECRAFT_VERSION=1.21.1\nMODLOADER=NeoForge\n');
  const library = new AdmZip();
  library.addFile('META-INF/neoforge.mods.toml', Buffer.from('[[mods]]\nmodId="library"\nversion="1"\n'));
  assert.deepEqual(await ensureModDependencies(root, new Fixtures({ library: [library.toBuffer()] })), { installed: ['library-0.jar'] });
  assert.deepEqual(await fs.readFile(path.join(root, 'mods', 'ars_nouveau.jar')), jar);
});

test('duplicate resources are also tolerated inside embedded jars', () => {
  const inner = duplicateEntry(fabric('inner', '1', {}, {}, { 'META-INF/LICENSE.txt': Buffer.from('First') }), 'META-INF/LICENSE.txt', 'Second');
  const outer = fabric('outer', '1', {}, { jars: [{ file: 'inner.jar' }] }, { 'inner.jar': inner });
  assert.deepEqual(readMods(outer, 'outer.jar').map(m => [m.id, m.embedded]), [['outer', false], ['inner', true]]);
});

test('duplicate metadata and referenced embedded jars remain rejected', () => {
  const metadata = duplicateEntry(fabric('first', '1'), 'fabric.mod.json', JSON.stringify({ id: 'second', version: '2' }));
  assert.throws(() => readMods(metadata, 'ambiguous.jar'), /Duplicate entry fabric.mod.json/);
  const outer = fabric('outer', '1', {}, { jars: [{ file: 'inner.jar' }] }, { 'inner.jar': fabric('first', '1') });
  assert.throws(() => readMods(duplicateEntry(outer, 'inner.jar', fabric('second', '2')), 'outer.jar'), /Duplicate entry inner.jar/);
});

test('metadata inspection still enforces decompressed size limits', () => {
  const zip = new AdmZip();
  zip.addFile('fabric.mod.json', Buffer.alloc(2 * 1024 * 1024 + 1, ' '));
  assert.throws(() => readMods(zip.toBuffer(), 'oversized.jar'), /Oversized fabric.mod.json/);
});

test('Fabric metadata accepts literal controls without changing dependencies or installed jars', async t => {
  const zip = new AdmZip();
  const description = 'First line\r\nSecond\tline\u0000 with "quotes" and \\slashes';
  const metadata = JSON.stringify({ schemaVersion: 1, id: 'weaponmaster', version: '4.4.4', description, depends: { library: '>=1.0' } });
  zip.addFile('fabric.mod.json', Buffer.from('\uFEFF' + metadata.replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\u0000/g, '\u0000')));
  const jar = zip.toBuffer();
  const root = await pack(t, { 'weaponmaster.jar': jar, 'library.jar': fabric('library', '1.0') }, 'MINECRAFT_VERSION=26.1.1\nMODLOADER=Fabric\nMODLOADER_VERSION=0.18.0\n');
  const mods = readMods(jar, 'weaponmaster.jar', 'fabric');
  assert.equal(mods[0].id, 'weaponmaster');
  assert.deepEqual(mods[0].requirements, [{ id: 'library', range: '>=1.0', kind: 'fabric', owner: 'weaponmaster' }]);
  const sources = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(root, sources), { installed: [] });
  assert.deepEqual(sources.requested, []);
  assert.deepEqual(await fs.readFile(path.join(root, 'mods', 'weaponmaster.jar')), jar);
  await fs.unlink(path.join(root, 'mods', 'library.jar'));
  assert.deepEqual(await ensureModDependencies(root, new Fixtures({ library: [fabric('library', '1.0')] })), { installed: ['library-0.jar'] });
});

test('Fabric compatibility parsing still rejects broken JSON structure', () => {
  for (const source of ['{"id":"broken" "version":"1"}', '{"id":"unterminated}', '{"id":\u0000"broken"}']) {
    const zip = new AdmZip();
    zip.addFile('fabric.mod.json', Buffer.from(source));
    assert.throws(() => readMods(zip.toBuffer(), 'broken.jar', 'fabric'), SyntaxError);
  }
});

test('Fabric schema 1 dependencies on installed client-only API modules work offline', async t => {
  const clientApi = fabric('fabric-key-mapping-api-v1', '1.0', { client_transitive: '*' }, { environment: 'client' });
  const api = fabric('fabric-api', '1.0', {}, { jars: [{ file: 'META-INF/jars/keys.jar' }] }, { 'META-INF/jars/keys.jar': clientApi });
  const root = await pack(t, {
    'emotecraft.jar': fabric('emotecraft', '1', { 'fabric-key-mapping-api-v1': '*' }),
    'fabric-api.jar': api,
  }, 'MINECRAFT_VERSION=26.1.2\nMODLOADER=Fabric\n');
  const sources = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(root, sources), { installed: [] });
  assert.deepEqual(sources.requested, []);
  assert.deepEqual(await fs.readFile(path.join(root, 'mods', 'fabric-api.jar')), api);
});

test('Fabric disabled dependency handling preserves absent, version and schema constraints', async t => {
  for (const [schemaVersion, range, includeClient, includeActive] of [
    [1, '*', false, false], [1, '>=2', true, false], [2, '*', true, false], [1, '>=2', true, true],
  ] as const) {
    const root = await pack(t, {
      'root.jar': fabric('root', '1', { keys: range }, { schemaVersion }),
      ...(includeClient ? { 'client.jar': fabric('keys', '1', {}, { environment: 'client' }) } : {}),
      ...(includeActive ? { 'active.jar': fabric('keys', '1') } : {}),
    }, 'MINECRAFT_VERSION=26.1.2\nMODLOADER=Fabric\n');
    await assert.rejects(ensureModDependencies(root, new Fixtures({})), /Mod dependency check failed/);
  }
});

test('client-only candidates cannot satisfy a missing server dependency', async t => {
  const root = await pack(t, { 'root.jar': fabric('root', '1', { keys: '*' }) }, 'MINECRAFT_VERSION=26.1.2\nMODLOADER=Fabric\n');
  await assert.rejects(ensureModDependencies(root, new Fixtures({ keys: [fabric('keys', '1', {}, { environment: 'client' })] })), /Mod dependency check failed/);
  assert.deepEqual(await fs.readdir(path.join(root, 'mods')), ['root.jar']);
});

test('Maven ranges respect inclusive/exclusive bounds, exact versions, unions and numeric components', () => {
  for (const [version, range, expected] of [
    ['1.3.0', '[1.3.0,)', true], ['1.2.9', '[1.3.0,)', false], ['2.0', '[1.3,2.0)', false],
    ['1.20.1', '[1.20.1]', true], ['1.20.2', '[1.20.1]', false], ['1.3', '(,1.2],[1.3,)', true],
    ['1.2.3.10', '[1.2.3.9,)', true], ['1.3.0-beta', '[1.3.0,)', false], ['1.3.0-beta', '[1.3.0]', false],
    ['1.0', '(, 1.1)', true],
  ] as const) assert.equal(matches(version, range, 'maven'), expected, `${version} ${range}`);
  assert.equal(matches('1.4.0', ['>=1.3.0 <2', '>=3'], 'fabric'), true);
  assert.equal(matches('2.1.0', ['>=1.3.0 <2', '>=3'], 'fabric'), false);
  assert.equal(matches('0.9.0', '^0.1.0', 'fabric'), true);
  assert.equal(matches('1.0.0-beta', '^0.1.0', 'fabric'), false);
  assert.equal(matches('1.2.1', '1.2', 'fabric'), false);
  assert.equal(matches('1.2.0', '1.2', 'fabric'), true);
  assert.equal(matches('1.2.3.4', '>=1.2.3.3', 'fabric'), true);
  assert.equal(matches('1.3.0-rc1', '>=1.2.0', 'fabric'), true);
  assert.equal(matches('1.3.0-rc1', '~1.2.0', 'fabric'), false);
  assert.equal(matches('1.2.0-alpha.1', '1.2.x', 'fabric'), true);
  assert.equal(matches('release-string', '=release-string', 'fabric'), true);
});

test('Maven dotted prerelease ranges validate Connector versions without semver build stripping', () => {
  for (const [version, range, expected] of [
    ['1.0.0-beta.3+1.20.1', '[1.0.0-beta.18,)', false],
    ['1.0.0-beta.18+1.20.1', '[1.0.0-beta.18,)', true],
    ['1.0.0-beta.46+1.20.1', '[1.0.0-beta.18,)', true],
    ['1.0.0-beta.9+1.20.1', '[1.0.0-beta.18,)', false],
    ['1.0.0-beta.18+1.20.1', '(,1.0.0-beta.18]', false],
    ['1.0.0-beta.46+1.20.1', '[1.0.0,)', false],
    ['1.0.0-rc.1', '[1.0.0-beta.18,1.0.0)', true],
    ['1.0.0-sp.1', '[1.0.0,)', true],
    ['1.0.0+mc', '[1.0.0-sp.1,)', true],
    ['1.0.0-beta+mc', '[1.0.0,)', undefined],
    ['1.0.0-custom', '[1.0.0,)', undefined],
    ['${file.jarVersion}', '[1.0.0-beta.18,)', undefined],
  ] as const) assert.equal(matches(version, range, 'maven'), expected, `${version} ${range}`);
});

test('Connector wrapper exposes its primary mod and keeps its bundled libraries embedded', () => {
  assert.deepEqual(readMods(connector(), 'connector.jar', 'forge').map(m => [m.id, m.version, m.embedded]), [
    ['connectormod', '1.0.0-beta.46+1.20.1', false], ['connector_bundled', '1.0', true],
  ]);
});

test('an installed Connector wrapper satisfies Extras without downloading a duplicate', async t => {
  const root = await pack(t, {
    'Connector.jar': connector(),
    'extras.jar': forge('connectorextras_architectury_bridge', '1.11.2+1.20.1', { connectormod: '[1.0.0-beta.18, )' }),
  });
  const sources = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(root, sources), { installed: [] });
  assert.deepEqual(sources.requested, []);
});

test('missing Connector rejects beta.3, installs a compatible wrapper and checks newly enabled Fabric mods', async t => {
  const root = await pack(t, {
    'extras.jar': forge('connectorextras_architectury_bridge', '1', { connectormod: '[1.0.0-beta.18, )' }),
    'fabric-mod.jar': fabric('fabric_mod', '1.0.0', { fabric_lib: '>=2.0.0' }),
  });
  const sources = new Fixtures({
    connectormod: [connector('1.0.0-beta.3+1.20.1'), connector()],
    fabric_lib: [fabric('fabric_lib', '2.0.0')],
  });
  assert.deepEqual((await ensureModDependencies(root, sources)).installed, ['connectormod-1.jar', 'fabric_lib-0.jar']);
  const offline = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(root, offline), { installed: [] });
  assert.deepEqual(offline.requested, []);
});

test('a genuinely outdated installed Connector is preserved and reports its version without network', async t => {
  const old = connector('1.0.0-beta.3+1.20.1');
  const root = await pack(t, {
    'Connector.jar': old,
    'extras.jar': forge('connectorextras_architectury_bridge', '1', { connectormod: '[1.0.0-beta.18,)' }),
  });
  const sources = new Fixtures({ connectormod: [connector()] });
  await assert.rejects(ensureModDependencies(root, sources), (err: any) => /installed: 1.0.0-beta.3\+1.20.1/.test(err.reason));
  assert.deepEqual(sources.requested, []);
  assert.deepEqual(await fs.readFile(path.join(root, 'mods/Connector.jar')), old);
});

test('Connector enables Fabric dependencies on Forge while foreign mods without it stay inactive', async t => {
  for (const withConnector of [false, true]) {
    const root = await pack(t, {
      ...(withConnector ? { 'Connector.jar': connector() } : {}),
      'fabric-mod.jar': fabric('fabric_mod', '1.0.0', { fabric_lib: '>=2.0.0' }),
    });
    const sources = new Fixtures({ fabric_lib: [fabric('fabric_lib', '2.0.0')] });
    assert.deepEqual((await ensureModDependencies(root, sources)).installed, withConnector ? ['fabric_lib-0.jar'] : []);
  }
});

test('malformed Connector payload declarations are rejected during inspection', () => {
  const zip = new AdmZip(connector());
  const payload = zip.getEntries().find(e => e.entryName.endsWith('-mod.jar'))!;
  zip.deleteFile(payload);
  assert.throws(() => readMods(zip.toBuffer(), 'broken.jar', 'forge'), /Missing or oversized embedded JAR/);
});

test('universal JARs use the active loader descriptor, including embedded libraries', () => {
  const jar = universalNecronomicon();
  for (const [loader, dependency] of [['forge', 'forge'], ['neoforge', 'neoforge'], ['fabric', 'fabric']] as const) {
    const mods = readMods(jar, 'Necronomicon.jar', loader);
    assert.equal(mods.length, 1);
    assert.equal(mods[0].loader, loader);
    assert.equal(mods[0].requirements[0].id, dependency);
    assert.equal(mods[0].version, '1.6.0');
    const wrapper = forge('wrapper', '1', {}, {
      'META-INF/jarjar/metadata.json': JSON.stringify({ jars: [{ path: 'META-INF/jarjar/necronomicon.jar' }] }),
      'META-INF/jarjar/necronomicon.jar': jar,
    });
    const embedded = readMods(wrapper, 'wrapper.jar', loader).find(m => m.id === 'necronomicon')!;
    assert.equal(embedded.loader, loader);
    assert.equal(embedded.embedded, true);
  }
  const neoOnly = new AdmZip(jar);
  neoOnly.deleteFile('META-INF/mods.toml');
  neoOnly.deleteFile('fabric.mod.json');
  assert.equal(readMods(neoOnly.toBuffer(), 'neo-only.jar', 'forge')[0].loader, 'neoforge');
});

test('Ascendra NightLib repair uses installed universal Necronomicon without downloading duplicates', async t => {
  const existing = universalNecronomicon();
  const root = await pack(t, {
    'customnetherportals.jar': forge('customnetherportals', '3', { nightlib: '[1.3.0,)' }),
    'item_obliterator.jar': forge('item_obliterator', '2', { necronomicon: '*' }),
    'Necronomicon-Forge.jar': existing,
  });
  const sources = new Fixtures({ nightlib: [forge('nightlib', '1.3.0', { necronomicon: '[1.6,)' })] });
  assert.deepEqual(await ensureModDependencies(root, sources), { installed: ['nightlib-0.jar'] });
  assert.deepEqual(sources.requested, ['nightlib']);
  assert.deepEqual(await fs.readFile(path.join(root, 'mods/Necronomicon-Forge.jar')), existing);
  const offline = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(root, offline), { installed: [] });
  assert.deepEqual(offline.requested, []);
});

test('a downloaded universal dependency is validated against Forge metadata', async t => {
  const root = await pack(t, { 'item_obliterator.jar': forge('item_obliterator', '2', { necronomicon: '[1.6,)' }) });
  assert.deepEqual(await ensureModDependencies(root, new Fixtures({ necronomicon: [universalNecronomicon()] })), { installed: ['necronomicon-0.jar'] });
});

test('real duplicate IDs remain rejected and identify the conflicting file and loader', async t => {
  const original = forge('root', '1', { lib: '[1,)' });
  const root = await pack(t, { 'root.jar': original });
  const duplicate = new AdmZip(forge('lib', '1'));
  duplicate.addFile('META-INF/mods.toml', Buffer.from(duplicate.readAsText('META-INF/mods.toml') + '\n[[mods]]\nmodId="root"\nversion="2"\n'));
  await assert.rejects(ensureModDependencies(root, new Fixtures({ lib: [duplicate.toBuffer()] })), (err: any) => /duplicate mod ID root; already provided by root.jar \(forge, 1\)/.test(err.reason));
  assert.deepEqual(await fs.readFile(path.join(root, 'mods/root.jar')), original);
  assert.deepEqual(await fs.readdir(path.join(root, 'mods')), ['root.jar']);
});

test('bundled dependencies, provides aliases and client-only declarations are respected', () => {
  const nested = fabric('lib', '1.3.0', {}, { provides: ['lib_alias'] });
  const jar = fabric('root', '1.0.0', { lib_alias: '>=1.3.0' }, { jars: [{ file: 'META-INF/jars/lib.jar' }] }, { 'META-INF/jars/lib.jar': nested });
  assert.deepEqual(readMods(jar, 'a.jar').map(m => [m.id, m.embedded]), [['root', false], ['lib', true], ['lib_alias', true]]);
  assert.deepEqual(readMods(fabric('client', '1', { unavailable: '*' }, { environment: 'client' }), 'client.jar'), []);
  const root = forge('root', '${file.jarVersion}', {}, {
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nImplementation-Version: 2.3.4\r\n',
    'META-INF/jarjar/metadata.json': JSON.stringify({ jars: [{ path: 'META-INF/jarjar/lib.jar' }] }),
    'META-INF/jarjar/lib.jar': forge('lib', '1.0'),
  });
  assert.deepEqual(readMods(root, 'f.jar').map(m => [m.id, m.version, m.embedded]), [['root', '2.3.4', false], ['lib', '1.0', true]]);
});

test('repairs the reported NightLib failure including Architectury, then works offline on the next start', async t => {
  const root = await pack(t, { 'portals.jar': forge('customnetherportals', '3.0.0', { nightlib: '[1.3.0,)' }) });
  const sources = new Fixtures({
    nightlib: [forge('nightlib', '1.3.0', { architectury: '[9.2.14,)', forge: '[47,)', minecraft: '[1.20.1,)' })],
    architectury: [forge('architectury', '9.2.14')],
  });
  assert.deepEqual((await ensureModDependencies(root, sources)).installed, ['nightlib-0.jar', 'architectury-0.jar']);
  assert.deepEqual(sources.requested, ['nightlib', 'architectury']);
  const offline = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(root, offline), { installed: [] });
  assert.deepEqual(offline.requested, []);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, '.mc-dash-dependencies.json'), 'utf8')).installed.length, 2);
});

test('backtracks when a newer candidate introduces a transitive version conflict', async t => {
  const root = await pack(t, { 'root.jar': forge('root', '1', { lib: '[1,)', shared: '[1,2)' }), 'shared.jar': forge('shared', '1.5') });
  const sources = new Fixtures({ lib: [forge('lib', '2', { shared: '[2,)' }), forge('lib', '1', { shared: '[1,2)' })] });
  assert.deepEqual((await ensureModDependencies(root, sources)).installed, ['lib-1.jar']);
  assert.equal((await fs.readdir(path.join(root, 'mods'))).includes('lib-0.jar'), false);
});

test('skips wrong IDs, versions, Minecraft versions and loaders before choosing a compatible JAR', async t => {
  const root = await pack(t, { 'root.jar': forge('root', '1', { lib: '[2,3)' }) });
  const sources = new Fixtures({ lib: [forge('other', '2'), forge('lib', '1'), fabric('lib', '2'), forge('lib', '2', { minecraft: '[1.21,)' }), forge('lib', '2')] });
  assert.deepEqual((await ensureModDependencies(root, sources)).installed, ['lib-4.jar']);
});

test('all owners must agree on a dependency version and existing incompatible mods are preserved', async t => {
  const old = forge('lib', '1.0');
  const root = await pack(t, { 'root.jar': forge('root', '1', { lib: '[2,)' }), 'lib.jar': old });
  await assert.rejects(ensureModDependencies(root, new Fixtures({ lib: [forge('lib', '2')] })), /Mod dependency check failed/);
  assert.deepEqual(await fs.readFile(path.join(root, 'mods/lib.jar')), old);
  const other = await pack(t, { 'a.jar': forge('a', '1', { lib: '[1,2)' }), 'b.jar': forge('b', '1', { lib: '[2,3)' }) });
  await assert.rejects(ensureModDependencies(other, new Fixtures({ lib: [forge('lib', '1.5'), forge('lib', '2.5')] })));
  assert.deepEqual(await fs.readdir(path.join(other, 'mods')), ['a.jar', 'b.jar']);
});

test('failed recursive resolution rolls back every new JAR and cleans staging files', async t => {
  const original = forge('root', '1', { lib: '[1,)' });
  const root = await pack(t, { 'root.jar': original });
  await assert.rejects(ensureModDependencies(root, new Fixtures({ lib: [forge('lib', '1', { unavailable: '[1,)' })] })));
  assert.deepEqual(await fs.readdir(root), ['mods', 'variables.txt']);
  assert.deepEqual(await fs.readdir(path.join(root, 'mods')), ['root.jar']);
  assert.deepEqual(await fs.readFile(path.join(root, 'mods/root.jar')), original);
});

test('new transitive constraints cannot approve an unknown downloaded version comparison', async t => {
  const root = await pack(t, { 'root.jar': forge('root', '1', { lib: '*' }) });
  const sources = new Fixtures({ lib: [forge('lib', '1.0-beta', { child: '*' })], child: [forge('child', '1', { lib: '[1.0,)' })] });
  await assert.rejects(ensureModDependencies(root, sources));
  assert.deepEqual(await fs.readdir(path.join(root, 'mods')), ['root.jar']);
});

test('Fabric optional dependencies and client-only mods do not trigger downloads; cycles terminate', async t => {
  const root = await pack(t, {
    'a.jar': fabric('a', '1.0.0', { b: '>=1.0.0' }, { recommends: { absent: '*' } }),
    'client.jar': fabric('client', '1.0.0', { absent: '*' }, { environment: 'client' }),
  }, 'MINECRAFT_VERSION=1.20.1\nMODLOADER=Fabric\nMODLOADER_VERSION=0.16.0\n');
  const source = new Fixtures({ b: [fabric('b', '1.0.0', { a: '>=1.0.0' })] });
  assert.deepEqual((await ensureModDependencies(root, source)).installed, ['b-0.jar']);
  assert.deepEqual(source.requested, ['b']);
});

test('Forge embedded dependencies satisfy missing-mod checks without network', async t => {
  const root = await pack(t, { 'root.jar': forge('root', '1', { lib: '[1,)' }, {
    'META-INF/jarjar/metadata.json': JSON.stringify({ jars: [{ path: 'META-INF/jarjar/lib.jar' }] }),
    'META-INF/jarjar/lib.jar': forge('lib', '1'),
  }) });
  const sources = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(root, sources), { installed: [] });
  assert.deepEqual(sources.requested, []);
});

test('missing runtime information and corrupt JARs produce actionable errors', async t => {
  const root = await pack(t, { 'root.jar': forge('root', '1', { missing: '[1,)' }) }, '');
  await assert.rejects(ensureModDependencies(root, new Fixtures({})), (err: any) => err.code === 'MOD_DEPENDENCY_UNRESOLVED' && /could not be determined/.test(err.reason));
  await fs.writeFile(path.join(root, 'mods/broken.jar'), 'not a jar');
  await assert.rejects(ensureModDependencies(root, new Fixtures({})), (err: any) => /Cannot inspect broken.jar/.test(err.reason));
});

test('installed Forge arguments override stale variables and manifest detection supports a fresh pack', async t => {
  const root = await pack(t, {});
  const lib = path.join(root, 'libraries/net/minecraftforge/forge/1.20.1-47.4.18');
  await fs.mkdir(lib, { recursive: true });
  await fs.writeFile(path.join(root, 'variables.txt'), 'MINECRAFT_VERSION=1.21\nMODLOADER=Fabric\n');
  await fs.writeFile(path.join(lib, 'unix_args.txt'), '--fml.mcVersion\n1.20.1\n');
  assert.deepEqual(await detectModRuntime(root), { minecraft: '1.20.1', loader: 'forge', loaderVersion: '47.4.18' });
  await fs.rm(path.join(root, 'libraries'), { recursive: true });
  await fs.rm(path.join(root, 'variables.txt'));
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({ minecraft: { version: '1.20.1', modLoaders: [{ id: 'forge-47.4.18', primary: true }] } }));
  assert.deepEqual(await detectModRuntime(root), { minecraft: '1.20.1', loader: 'forge', loaderVersion: '47.4.18' });
});

test('download verifies checksums, sizes and trusted paths before writing anything', async () => {
  const bytes = forge('lib', '1');
  const hash = crypto.createHash('sha512').update(bytes).digest('hex');
  const fetcher = (async () => new Response(bytes)) as typeof fetch;
  const source = new DependencySources(fetcher);
  const artifact: Artifact = { filename: 'lib.jar', url: 'https://cdn.modrinth.com/data/lib.jar', hashes: { sha512: hash }, source: 'test' };
  assert.deepEqual(await source.download(artifact), bytes);
  await assert.rejects(source.download({ ...artifact, hashes: { sha512: '0'.repeat(128) } }), /Checksum mismatch/);
  await assert.rejects(source.download({ ...artifact, size: 1 }), /Size mismatch/);
  await assert.rejects(source.download({ ...artifact, filename: '../lib.jar' }), /Unsafe/);
  await assert.rejects(source.download({ ...artifact, url: 'http://127.0.0.1/lib.jar' }), /Untrusted/);
  await assert.rejects(source.download({ ...artifact, hashes: {} }), /verifiable checksum/);
});

test('HTTP retries transient failures but not forbidden responses', async () => {
  const bytes = Buffer.from('jar');
  const artifact: Artifact = { filename: 'lib.jar', url: 'https://cdn.modrinth.com/a.jar', hashes: { sha1: crypto.createHash('sha1').update(bytes).digest('hex') }, source: 'test' };
  let calls = 0;
  const source = new DependencySources((async () => ++calls === 1 ? new Response('', { status: 503 }) : new Response(bytes)) as typeof fetch);
  assert.deepEqual(await source.download(artifact), bytes);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(new DependencySources((async () => { calls++; return new Response('', { status: 403 }); }) as typeof fetch).download(artifact), /HTTP 403/);
  assert.equal(calls, 1);
});

test('CDN redirects are supported and every redirect target is checked', async () => {
  const bytes = Buffer.from('jar');
  const artifact: Artifact = { filename: 'lib.jar', url: 'https://edge.forgecdn.net/a.jar', hashes: { sha1: crypto.createHash('sha1').update(bytes).digest('hex') }, source: 'test' };
  const urls: string[] = [];
  const fetcher = (async (url: string) => {
    urls.push(url);
    return url.includes('edge.') ? new Response('', { status: 302, headers: { location: 'https://mediafilez.forgecdn.net/a.jar' } }) : new Response(bytes);
  }) as typeof fetch;
  assert.deepEqual(await new DependencySources(fetcher).download(artifact), bytes);
  assert.deepEqual(urls, ['https://edge.forgecdn.net/a.jar', 'https://mediafilez.forgecdn.net/a.jar']);
  let calls = 0;
  const unsafe = (async () => { calls++; return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secrets.jar' } }); }) as typeof fetch;
  await assert.rejects(new DependencySources(unsafe).download(artifact), /Untrusted/);
  assert.equal(calls, 1);
});

test('Modrinth uses parent file hashes to discover dependencies whose project slug differs from the mod ID', async t => {
  const parentJar = forge('parent', '1', { internal_id: '[1,)' });
  const root = await pack(t, { 'parent.jar': parentJar });
  const dependency = forge('internal_id', '1.0');
  const artifact = { filename: 'library.jar', url: 'https://cdn.modrinth.com/library.jar', primary: true, hashes: { sha1: crypto.createHash('sha1').update(dependency).digest('hex') } };
  const hash = crypto.createHash('sha1').update(parentJar).digest('hex');
  const urls: string[] = [];
  const fetcher = (async (url: string) => {
    urls.push(url);
    if (url.includes(`/version_file/${hash}`)) return new Response(JSON.stringify({ dependencies: [{ dependency_type: 'required', version_id: 'PINNED', project_id: 'different-slug' }] }));
    if (url.endsWith('/version/PINNED')) return new Response(JSON.stringify({ id: 'PINNED', project_id: 'different-slug', game_versions: ['1.20.1'], loaders: ['forge'], version_type: 'release', files: [artifact] }));
    if (url === artifact.url) return new Response(dependency);
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
  const sources = new DependencySources(fetcher, '');
  assert.deepEqual((await ensureModDependencies(root, sources)).installed, ['library.jar']);
  assert.equal(urls.length, 3);
});

test('Connector resolves via its official project ID when parent hash lookup is unavailable', async t => {
  const root = await pack(t, { 'extras.jar': forge('connectorextras_architectury_bridge', '1', { connectormod: '[1.0.0-beta.18,)' }) });
  const jar = connector();
  const artifact = { filename: 'Connector.jar', url: 'https://cdn.modrinth.com/Connector.jar', hashes: { sha512: crypto.createHash('sha512').update(jar).digest('hex') } };
  const urls: string[] = [];
  const fetcher = (async (url: string) => {
    urls.push(url);
    if (url.includes('/version_file/')) return new Response('', { status: 404 });
    if (url.includes('/project/u58R1TMW/version?')) {
      const query = new URL(url).searchParams;
      assert.equal(query.get('game_versions'), '["1.20.1"]');
      assert.equal(query.get('loaders'), '["forge"]');
      return new Response(JSON.stringify([{ id: 'release', project_id: 'u58R1TMW', game_versions: ['1.20.1'], loaders: ['forge'], version_type: 'beta', files: [artifact] }]));
    }
    if (url === artifact.url) return new Response(jar);
    assert.fail(`Unexpected request: ${url}`);
  }) as typeof fetch;
  assert.deepEqual((await ensureModDependencies(root, new DependencySources(fetcher, ''))).installed, ['Connector.jar']);
  assert.equal(urls.length, 3);
});

test('CurseForge-only dependencies use the configured key, loader/version filters, and official checksum', async t => {
  const root = await pack(t, { 'root.jar': forge('root', '1', { curse_lib: '[1,)' }) });
  const jar = forge('curse_lib', '1.2');
  const urls: string[] = [];
  const fetcher = (async (url: string, opts: any) => {
    urls.push(url);
    if (url.startsWith('https://api.modrinth.com')) return new Response('', { status: 404 });
    if (url.startsWith('https://api.curseforge.com')) {
      assert.equal(opts.headers['x-api-key'], 'test-key');
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('gameVersion'), '1.20.1');
      assert.equal(parsed.searchParams.get('modLoaderType'), '1');
      if (parsed.pathname.endsWith('/mods/search')) return new Response(JSON.stringify({ data: [{ id: 123 }] }));
      return new Response(JSON.stringify({ data: [{ fileName: 'curse.jar', downloadUrl: 'https://mediafilez.forgecdn.net/curse.jar', gameVersions: ['1.20.1', 'Forge'], fileLength: jar.length, hashes: [{ algo: 1, value: crypto.createHash('sha1').update(jar).digest('hex') }], id: 456 }] }));
    }
    assert.equal(opts.headers['x-api-key'], undefined);
    return new Response(jar);
  }) as typeof fetch;
  assert.deepEqual((await ensureModDependencies(root, new DependencySources(fetcher, 'test-key'))).installed, ['curse.jar']);
  assert.ok(urls.some(url => url.includes('/mods/123/files')));
});

test('NeoForge required/incompatible metadata and Forge client-only dependency declarations are understood', () => {
  const zip = new AdmZip();
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from('modLoader="javafml"\nloaderVersion="[1,)"\n[[mods]]\nmodId="neo"\nversion="1"\n[[dependencies.neo]]\nmodId="required"\ntype="required"\nversionRange="[1,)"\n[[dependencies.neo]]\nmodId="bad"\ntype="incompatible"\nversionRange="[1,)"\n[[dependencies.neo]]\nmodId="client"\ntype="required"\nside="CLIENT"\n'));
  const [mod] = readMods(zip.toBuffer(), 'neo.jar');
  assert.equal(mod.loader, 'neoforge');
  assert.deepEqual(mod.requirements.map(r => r.id), ['required']);
  assert.deepEqual(mod.conflicts.map(r => r.id), ['bad']);
});

// NeoForge's authoritative compatibility aliases are in VersionSupportMatrix:
// https://maven.neoforged.net/releases/net/neoforged/fancymodloader/loader/4.0.42/loader-4.0.42-sources.jar
test('ATM10 dependency preflight still passes after NeoForge installs and on subsequent starts', async t => {
  const jar = neoforge('additional_lights', { minecraft: '[1.21,1.21.1)', neoforge: '[21.0,21.1)' });
  const root = await pack(t, { 'additional_lights.jar': jar }, '');
  const sources = new Fixtures({});
  assert.equal(await detectModRuntime(root), undefined);
  assert.deepEqual(await ensureModDependencies(root, sources), { installed: [] });

  // The first launch installs NeoForge; later Start/Restart checks can now
  // discover the exact Minecraft version from the installed launch arguments.
  const installed = path.join(root, 'libraries/net/neoforged/neoforge/21.1.200');
  await fs.mkdir(installed, { recursive: true });
  await fs.writeFile(path.join(installed, 'unix_args.txt'), '--fml.mcVersion 1.21.1\n');
  assert.deepEqual(await detectModRuntime(root), { minecraft: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.200' });
  for (let start = 0; start < 3; start++) {
    assert.deepEqual(await ensureModDependencies(root, sources), { installed: [] });
  }
  assert.deepEqual(sources.requested, []);
  assert.deepEqual(await fs.readFile(path.join(root, 'mods/additional_lights.jar')), jar);
});

test('NeoForge aliases also validate newly downloaded dependencies', async t => {
  const root = await pack(t, { 'root.jar': neoforge('root', { library: '[1,)' }) },
    'MINECRAFT_VERSION=1.21.1\nMODLOADER=NeoForge\nMODLOADER_VERSION=21.1.200\n');
  const sources = new Fixtures({ library: [neoforge('library', { minecraft: '[1.21,1.21.1)', neoforge: '[21.0,21.1)' })] });
  assert.deepEqual(await ensureModDependencies(root, sources), { installed: ['library-0.jar'] });
});

for (const { name, minecraft, loader, dependency, range } of [
  { name: 'future Minecraft requirement', minecraft: '1.21.1', loader: 'NeoForge', dependency: 'minecraft', range: '[1.21.2,)' },
  { name: 'other Minecraft patch', minecraft: '1.21.2', loader: 'NeoForge', dependency: 'minecraft', range: '[1.21,1.21.1)' },
  { name: 'NeoForge range excluding both actual and alias', minecraft: '1.21.1', loader: 'NeoForge', dependency: 'neoforge', range: '[21.0.167,21.1)' },
  { name: 'Forge does not inherit NeoForge aliases', minecraft: '1.21.1', loader: 'Forge', dependency: 'minecraft', range: '[1.21,1.21.1)' },
]) {
  test(`compatibility aliases still reject ${name}`, async t => {
    const jar = loader === 'Forge' ? forge('root', '1', { [dependency]: range }) : neoforge('root', { [dependency]: range });
    const root = await pack(t, { 'root.jar': jar }, `MINECRAFT_VERSION=${minecraft}\nMODLOADER=${loader}\nMODLOADER_VERSION=21.1.200\n`);
    await assert.rejects(ensureModDependencies(root, new Fixtures({})), (error: any) =>
      error.code === 'MOD_DEPENDENCY_UNRESOLVED' && error.reason.includes(`requires ${dependency}`));
    assert.deepEqual(await fs.readFile(path.join(root, 'mods/root.jar')), jar);
  });
}

// The cases below reproduce false positives found in published server packs.
test('legacy 1.12.2 Forge packs with stale mods.toml files are left to the loader', async t => {
  // RLCraft: EnhancedVisuals ships mcmod.info plus a leftover mods.toml that
  // requires CreativeCore 2.x, while the installed CreativeCore is mcmod.info-only.
  const legacy = (id: string, deps: Record<string, string> = {}) => new AdmZip(forge(id, '1', deps, { 'mcmod.info': '[]' })).toBuffer();
  const jars = {
    'EnhancedVisuals.jar': legacy('enhancedvisuals', { creativecore: '[2.0.0,)' }),
    'CreativeCore.jar': (() => { const z = new AdmZip(); z.addFile('mcmod.info', Buffer.from('[]')); return z.toBuffer(); })(),
    'Other.jar': legacy('other'),
  };
  for (const vars of ['', 'MINECRAFT_VERSION=1.12.2\nMODLOADER=Forge\nMODLOADER_VERSION=14.23.5.2860\n']) {
    const sources = new Fixtures({});
    assert.deepEqual(await ensureModDependencies(await pack(t, jars, vars), sources), { installed: [] });
    assert.deepEqual(sources.requested, []);
  }
  // A modern pack with one dual-format jar is still checked.
  const modern = await pack(t, { 'dual.jar': legacy('dual', { lib: '[1,)' }), 'a.jar': forge('a', '1'), 'b.jar': forge('b', '1') });
  const sources = new Fixtures({ lib: [forge('lib', '1')] });
  assert.deepEqual((await ensureModDependencies(modern, sources)).installed, ['lib-0.jar']);
});

test('an old embedded copy does not trigger a conflict when a newer copy is installed', async t => {
  // Better MC [FABRIC] BMC1: Villager Names bundles Cloth Config 5.0.34 while
  // the pack installs 6.2.62; REI declares breaks cloth-config2 "<6.2-".
  const vars = 'MINECRAFT_VERSION=1.18.2\nMODLOADER=Fabric\nMODLOADER_VERSION=0.14.9\n';
  const rei = fabric('roughlyenoughitems', '8.2.470', {}, { breaks: { 'cloth-config2': '<6.2-' } });
  const bundler = fabric('villagernames', '4.0.4', {}, { jars: [{ file: 'META-INF/jars/cloth.jar' }] }, { 'META-INF/jars/cloth.jar': fabric('cloth-config2', '5.0.34') });
  const root = await pack(t, { 'rei.jar': rei, 'villagernames.jar': bundler, 'cloth.jar': fabric('cloth-config2', '6.2.62') }, vars);
  assert.deepEqual(await ensureModDependencies(root, new Fixtures({})), { installed: [] });
  // Only the old copy present: still a real conflict.
  const broken = await pack(t, { 'rei.jar': rei, 'villagernames.jar': bundler }, vars);
  await assert.rejects(ensureModDependencies(broken, new Fixtures({})), (err: any) => /roughlyenoughitems conflicts with cloth-config2/.test(err.reason));
});

test('Fabric jar-in-jar modules with unmet dependencies are dropped like Fabric Loader does', async t => {
  // Better MC [FABRIC] BMC1: megane bundles megane-applied-energistics-2,
  // which requires ae2; the pack has no AE2, so Fabric skips that module.
  const vars = 'MINECRAFT_VERSION=1.18.2\nMODLOADER=Fabric\nMODLOADER_VERSION=0.14.9\n';
  const module = fabric('megane-applied-energistics-2', '7.1.0', { 'megane-api': '*', ae2: '*' });
  const megane = fabric('megane', '7.5.1', {}, { jars: [{ file: 'META-INF/jars/api.jar' }, { file: 'META-INF/jars/ae2.jar' }] },
    { 'META-INF/jars/api.jar': fabric('megane-api', '7.5.1'), 'META-INF/jars/ae2.jar': module });
  const sources = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(await pack(t, { 'megane.jar': megane }, vars), sources), { installed: [] });
  assert.deepEqual(sources.requested, []);
  // A module something else needs is not optional, and top-level mods never are.
  const needed = await pack(t, { 'megane.jar': megane, 'user.jar': fabric('user', '1', { 'megane-applied-energistics-2': '*' }) }, vars);
  await assert.rejects(ensureModDependencies(needed, new Fixtures({})), /Mod dependency check failed/);
  await assert.rejects(ensureModDependencies(await pack(t, { 'module.jar': module, 'megane.jar': megane }, vars), new Fixtures({})), /Mod dependency check failed/);
  // Blockus: its bundled Terraform Wood API needs a client-only Fabric API
  // module that is present but disabled on servers; it must stay loaded.
  const api = fabric('fabric-api', '0.54.0', {}, { jars: [{ file: 'META-INF/jars/r.jar' }] }, { 'META-INF/jars/r.jar': fabric('fabric-renderer-registries-v1', '3.2.11', {}, { environment: 'client' }) });
  const blockus = fabric('blockus', '2.4.7', { 'terraform-wood-api-v1': '>=3.0.0' }, { jars: [{ file: 'META-INF/jars/t.jar' }] }, { 'META-INF/jars/t.jar': fabric('terraform-wood-api-v1', '3.0.0', { 'fabric-renderer-registries-v1': '*' }) });
  assert.deepEqual(await ensureModDependencies(await pack(t, { 'api.jar': api, 'blockus.jar': blockus }, vars), new Fixtures({})), { installed: [] });
});

test('mods.toml line breaks inside basic strings are accepted like NightConfig does', () => {
  // ATM6: Immersive Posts declares credits="<newline>..." across several lines.
  const toml = 'modLoader="javafml"\nloaderVersion="[36,)"\nlicense="x"\n[[mods]]\nmodId="immersiveposts"\nversion="4.3.0-1"\n\tcredits="\nInspired by \\"others\\" # not a comment\n\n"\ndescription=\'\'\'\nmulti\n\'\'\'\n[[dependencies.immersiveposts]]\nmodId="immersiveengineering"\nmandatory=true\nversionRange="[1,)"\nside="BOTH"\n';
  const zip = new AdmZip();
  zip.addFile('META-INF/mods.toml', Buffer.from(toml));
  assert.deepEqual(readMods(zip.toBuffer(), 'posts.jar').map(m => [m.id, m.requirements.map(r => r.id)]), [['immersiveposts', ['immersiveengineering']]]);
  const broken = new AdmZip();
  broken.addFile('META-INF/mods.toml', Buffer.from('[[mods]]\nmodId="x\nversion=1 = 2\n'));
  assert.throws(() => readMods(broken.toBuffer(), 'broken.jar'));
});

test('a declared nested jar missing from the file is skipped like the loader does', () => {
  // Fantasy MC Fabric: Unstructured declares IKWID_fabric-1.1+1.18.2.jar but ships IKWIDFa-1.1+1.18.2.jar.
  const outer = fabric('unstructured', '0.5.3', {}, { jars: [{ file: 'META-INF/jars/renamed.jar' }] });
  assert.deepEqual(readMods(outer, 'unstructured.jar').map(m => m.id), ['unstructured']);
});

test('only the jar-in-jar copy the loader would pick is judged', async t => {
  const vars = 'MINECRAFT_VERSION=1.20.1\nMODLOADER=Fabric\nMODLOADER_VERSION=0.16.0\n';
  const port = (version: string, mc: string) => fabric('forgeconfigapiport', version, { minecraft: mc });
  const bundle = (id: string, inner: Buffer) => fabric(id, '1', {}, { jars: [{ file: 'META-INF/jars/p.jar' }] }, { 'META-INF/jars/p.jar': inner });
  const user = fabric('user', '1', { forgeconfigapiport: '>=8.0.0' });
  // BigChadGuys Plus: an old bundled 3.2.3 (Minecraft 1.18 only) beside a top-level 8.0.3.
  const root = await pack(t, { 'old.jar': bundle('mobtimizations', port('3.2.3', '>=1.18 <1.19')), 'port.jar': port('8.0.3', '1.20.1'), 'user.jar': user }, vars);
  assert.deepEqual(await ensureModDependencies(root, new Fixtures({})), { installed: [] });
  // BounceSMP: a bundled library for another Minecraft version that nothing needs.
  const unused = await pack(t, { 'reaping.jar': bundle('reaping', fabric('sjvt', '1.2.0', { minecraft: '1.19.x' })) }, 'MINECRAFT_VERSION=1.18.2\nMODLOADER=Fabric\n');
  assert.deepEqual(await ensureModDependencies(unused, new Fixtures({})), { installed: [] });
  // But if the only copy cannot load and something needs it, that is reported.
  const only = await pack(t, { 'old.jar': bundle('mobtimizations', port('3.2.3', '>=1.18 <1.19')), 'user.jar': user }, vars);
  await assert.rejects(ensureModDependencies(only, new Fixtures({})), /Mod dependency check failed/);
  // Top-level mods are always judged.
  const top = await pack(t, { 'sjvt.jar': fabric('sjvt', '1.2.0', { minecraft: '1.19.x' }) }, 'MINECRAFT_VERSION=1.18.2\nMODLOADER=Fabric\n');
  await assert.rejects(ensureModDependencies(top, new Fixtures({})), (err: any) => /sjvt requires minecraft/.test(err.reason));
});

test('the runtime is read from a bundled loader installer or a start script before the first start', async t => {
  const cases: Array<[Record<string, string>, Runtime]> = [
    [{ 'forge-1.20.1-47.4.0-installer.jar': '' }, { minecraft: '1.20.1', loader: 'forge', loaderVersion: '47.4.0' }],
    [{ 'neoforge-21.1.172-installer.jar': '' }, { minecraft: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.172' }],
    [{ 'neoforge-21.0.167-installer.jar': '' }, { minecraft: '1.21', loader: 'neoforge', loaderVersion: '21.0.167' }],
    [{ 'startserver.sh': '#!/bin/bash\nFORGE_VERSION=47.4.0\nINSTALLER="forge-1.20.1-$FORGE_VERSION-installer.jar"\n' }, { minecraft: '1.20.1', loader: 'forge', loaderVersion: '47.4.0' }],
    [{ 'startserver.sh': 'NEOFORGE_VERSION=20.4.237\n' }, { minecraft: '1.20.4', loader: 'neoforge', loaderVersion: '20.4.237' }],
  ];
  for (const [files, expected] of cases) {
    const root = await pack(t, {}, '');
    for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(root, name), content);
    assert.deepEqual(await detectModRuntime(root), expected);
  }
  // ATM9: with the runtime known, a NeoForge-only descriptor in a Forge pack is ignored.
  const root = await pack(t, { 'sodiumoptionsapi.jar': neoforge('sodiumoptionsapi', { reeses_sodium_options: '*' }), 'a.jar': forge('a', '1') }, '');
  await fs.writeFile(path.join(root, 'startserver.sh'), 'FORGE_VERSION=47.4.0\nwget forge-1.20.1-${FORGE_VERSION}-installer.jar\n');
  assert.deepEqual(await ensureModDependencies(root, new Fixtures({})), { installed: [] });
});

test('an older bundled copy still satisfies a mod that needs it', async t => {
  // Fabric's solver may choose any available copy, so a newer one must not
  // hide the only version that fits, nor one that cannot load itself.
  const vars = 'MINECRAFT_VERSION=1.20.1\nMODLOADER=Fabric\nMODLOADER_VERSION=0.16.0\n';
  const bundle = (id: string, inner: Buffer) => fabric(id, '1', {}, { jars: [{ file: 'META-INF/jars/lib.jar' }] }, { 'META-INF/jars/lib.jar': inner });
  const pinned = await pack(t, { 'a.jar': bundle('a', fabric('lib', '1.0.0')), 'b.jar': bundle('b', fabric('lib', '2.0.0')), 'user.jar': fabric('user', '1', { lib: '<2.0.0' }) }, vars);
  assert.deepEqual(await ensureModDependencies(pinned, new Fixtures({})), { installed: [] });
  const unusable = await pack(t, { 'a.jar': bundle('a', fabric('lib', '1.0.0')), 'b.jar': bundle('b', fabric('lib', '2.0.0', { minecraft: '1.21.x' })), 'user.jar': fabric('user', '1', { lib: '*' }) }, vars);
  assert.deepEqual(await ensureModDependencies(unusable, new Fixtures({})), { installed: [] });
});

test('Forge version support aliases are honoured for the exact versions Forge lists', async t => {
  const run = async (minecraft: string, forgeVersion: string, deps: Record<string, string>) =>
    ensureModDependencies(await pack(t, { 'root.jar': forge('root', '1', deps) }, `MINECRAFT_VERSION=${minecraft}\nMODLOADER=Forge\nMODLOADER_VERSION=${forgeVersion}\n`), new Fixtures({}));
  // ATM6's Astral Sorcery and Cisco's Fantasy Medieval RPG's Simply Swords.
  assert.deepEqual(await run('1.16.5', '36.2.42', { minecraft: '[1.16.4]' }), { installed: [] });
  assert.deepEqual(await run('1.19.2', '43.5.1', { minecraft: '[1.19, 1.19.2)', forge: '[41,)' }), { installed: [] });
  await assert.rejects(run('1.16.5', '36.2.42', { minecraft: '[1.15.2]' }), /Mod dependency check failed/);
  await assert.rejects(run('1.18.2', '40.2.0', { minecraft: '[1.18.1]' }), /Mod dependency check failed/);
});

test('CurseForge CDN downloads carry the key, which is not forwarded to redirects or other hosts', async () => {
  const jar = forge('lib', '1');
  const seen: Array<[string, string | undefined]> = [];
  const fetcher = (async (url: string, opts: any) => {
    seen.push([new URL(url).hostname, opts.headers['x-api-key']]);
    return url.startsWith('https://edge.') ? new Response(null, { status: 302, headers: { location: 'https://mediafilez.forgecdn.net/lib.jar' } }) : new Response(jar);
  }) as typeof fetch;
  const artifact = (host: string) => ({ filename: 'lib.jar', url: `https://${host}/lib.jar`, hashes: { sha1: crypto.createHash('sha1').update(jar).digest('hex') }, source: 'test' });
  await new DependencySources(fetcher, 'test-key').download(artifact('edge.forgecdn.net'));
  await new DependencySources(fetcher, 'test-key').download(artifact('cdn.modrinth.com'));
  await new DependencySources(fetcher, '').download(artifact('edge.forgecdn.net'));
  assert.deepEqual(seen, [['edge.forgecdn.net', 'test-key'], ['mediafilez.forgecdn.net', undefined], ['cdn.modrinth.com', undefined], ['edge.forgecdn.net', undefined], ['mediafilez.forgecdn.net', undefined]]);
});

test('byte-identical duplicate metadata is accepted, differing duplicates are not', () => {
  // Better MC [FORGE] 1.16.5: Terraform 1.0.2 contains the same mods.toml twice.
  const jar = forge('terraform', '1.0.2');
  const toml = new AdmZip(jar).readFile('META-INF/mods.toml')!;
  assert.deepEqual(readMods(duplicateEntry(jar, 'META-INF/mods.toml', toml), 'terraform.jar').map(m => m.id), ['terraform']);
  assert.throws(() => readMods(duplicateEntry(jar, 'META-INF/mods.toml', toml.toString().replace('terraform', 'other')), 'terraform.jar'), /Duplicate entry/);
});

test('malformed Maven ranges are left to the loader', () => {
  // DeceasedCraft: Distant Horizons declares "[1.20, 1.20.1,)".
  assert.equal(matches('1.20.1', '[1.20, 1.20.1,)', 'maven'), undefined);
  assert.equal(matches('1.20.1', '[1.20,1.20.1)', 'maven'), false);
});

test('without a known runtime, mods for a loader the pack does not use are ignored', async t => {
  const stray = fabric('theimpossibleloader', '0.4.7', { fabric: '*' });
  const mods = { 'a.jar': forge('a', '1'), 'b.jar': forge('b', '1'), 'stray.jar': stray };
  assert.deepEqual(await ensureModDependencies(await pack(t, mods, ''), new Fixtures({})), { installed: [] });
  // Mods for the pack's own loader are still checked, and so is a Fabric pack.
  await assert.rejects(ensureModDependencies(await pack(t, { ...mods, 'c.jar': forge('c', '1', { lib: '[1,)' }) }, ''), new Fixtures({})), (err: any) => /Missing lib/.test(err.reason));
  await assert.rejects(ensureModDependencies(await pack(t, { 'stray.jar': stray }, ''), new Fixtures({})), (err: any) => /Missing fabric/.test(err.reason));
});

test('without a known runtime, universal jars are read for the loader the pack uses', async t => {
  const forgePack = { 'a.jar': forge('a', '1', { necronomicon: '[1.6.0,)' }), 'b.jar': forge('b', '1'), 'necronomicon.jar': universalNecronomicon() };
  assert.deepEqual(await ensureModDependencies(await pack(t, forgePack, ''), new Fixtures({})), { installed: [] });
  const fabricPack = { 'a.jar': fabric('a', '1', { necronomicon: '>=1.6.0' }), 'api.jar': fabric('fabric', '1'), 'necronomicon.jar': universalNecronomicon() };
  assert.deepEqual(await ensureModDependencies(await pack(t, fabricPack, ''), new Fixtures({})), { installed: [] });
});

test('fabric_loader_dependencies.json overrides are applied like Fabric Loader does', async t => {
  const vars = 'MINECRAFT_VERSION=1.21.1\nMODLOADER=Fabric\nMODLOADER_VERSION=0.16.9\n';
  const run = async (overrides: unknown, breaks = {}) => {
    const root = await pack(t, { 'armor.jar': fabric('armoroftheages', '1.4.3', { minecraft: '1.21' }, { breaks }), 'lib.jar': fabric('lib', '1.0.0') }, vars);
    if (overrides) {
      await fs.mkdir(path.join(root, 'config'));
      await fs.writeFile(path.join(root, 'config/fabric_loader_dependencies.json'), typeof overrides === 'string' ? overrides : JSON.stringify({ version: 1, overrides: { armoroftheages: overrides } }));
    }
    return ensureModDependencies(root, new Fixtures({}));
  };
  const pinned = (err: any) => /armoroftheages requires minecraft/.test(err.reason);
  await assert.rejects(run(undefined), pinned);
  // Medieval MC [FABRIC] MMC3 ships exactly this removal.
  assert.deepEqual(await run({ '-depends': { minecraft: 'IGNORED' } }), { installed: [] });
  assert.deepEqual(await run({ depends: { minecraft: '1.21.x' } }), { installed: [] });
  assert.deepEqual(await run({ depends: {}, '-breaks': { lib: '*' } }, { lib: '*' }), { installed: [] });
  await assert.rejects(run({ '-depends': { minecraft: '' }, '+depends': { extra: '*' } }), (err: any) => /requires extra/.test(err.reason));
  await assert.rejects(run({ '-depends': { other: '*' } }), pinned);
  await assert.rejects(run('{ broken'), pinned);
});

test('Connector ignores a Fabric copy of a mod that Forge already loads', async t => {
  // DeceasedCraft: the Forge mod lazyyyyy bundles a Fabric build of itself.
  const outer = forge('lazyyyyy', '0.14.19', {}, {
    'META-INF/jarjar/metadata.json': JSON.stringify({ jars: [{ path: 'META-INF/jars/x.jar' }] }),
    'META-INF/jars/x.jar': fabric('lazyyyyy', '0.14.19', { 'fabric-language-kotlin': '*' }),
  });
  assert.deepEqual(await ensureModDependencies(await pack(t, { 'connector.jar': connector(), 'lazy.jar': outer }), new Fixtures({})), { installed: [] });
});

test('Forge ports satisfy Fabric mods under Connector without downloading the originals', async t => {
  // DeceasedCraft: Resistance Balancer needs fabric-api; the pack has Forgified Fabric API.
  const api = new AdmZip();
  api.addFile('META-INF/mods.toml', Buffer.from('modLoader="javafml"\nloaderVersion="[47,)"\n[[mods]]\nmodId="fabric_api"\nversion="0.92.6+1.11.14+1.20.1"\nprovides=["fabric", "fabric-api"]\n'));
  const user = fabric('user', '1', { 'fabric-api': '>=0.92.0', fabric: '*', 'cloth-config2': '>=99' });
  const ports = { 'connector.jar': connector(), 'api.jar': api.toBuffer(), 'cloth.jar': forge('cloth_config', '11.1.136') };
  const sources = new Fixtures({});
  assert.deepEqual(await ensureModDependencies(await pack(t, { ...ports, 'user.jar': user }), sources), { installed: [] });
  assert.deepEqual(sources.requested, []);
  // A dependency nothing provides is still looked up.
  const missing = new Fixtures({ lib: [fabric('lib', '1')] });
  assert.deepEqual((await ensureModDependencies(await pack(t, { ...ports, 'user.jar': fabric('user', '1', { lib: '*' }) }), missing)).installed, ['lib-0.jar']);
});
