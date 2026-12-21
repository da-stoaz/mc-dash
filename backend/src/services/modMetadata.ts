// SPDX-License-Identifier: AGPL-3.0-only

import { unzipSync } from 'fflate';
import { parse } from '@iarna/toml';
import fs from 'fs/promises';
import path from 'path';

export type Loader = 'forge' | 'neoforge' | 'fabric';
export type Runtime = { minecraft: string; loader: Loader; loaderVersion?: string };
export type Requirement = { id: string; range: string | string[]; kind: 'maven' | 'fabric'; owner: string };
export type Mod = {
  id: string; version: string; requirements: Requirement[]; conflicts: Requirement[];
  file: string; loader: Loader; embedded: boolean;
  // The jar the declaration came from: file, or file!/nested.jar for jar-in-jar.
  origin?: string;
  serverDisabled?: boolean; schemaVersion?: number;
};
const MAX_METADATA = 2 * 1024 * 1024;
const MAX_NESTED = 256;

// Fabric's JsonReader accepts literal control characters inside quoted
// strings (notably multiline descriptions). JSON.parse does not. Escape only
// those characters, preserving their values and leaving other syntax strict.
function parseFabricMetadata(source: string) {
  let quoted = false;
  let escaped = false;
  let normalized = '';
  for (const char of source.replace(/^\uFEFF/, '')) {
    if (quoted && !escaped && char.charCodeAt(0) < 0x20) {
      normalized += `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
      continue;
    }
    normalized += char;
    if (escaped) escaped = false;
    else if (quoted && char === '\\') escaped = true;
    else if (char === '"') quoted = !quoted;
  }
  return JSON.parse(normalized);
}

// Forge reads mods.toml with NightConfig. Version 3.6.3, used by Forge 1.16.5,
// accepts line breaks inside "basic strings" that strict TOML forbids (ATM6's
// Immersive Posts has a multi-line credits="..."). Retry with those breaks
// escaped; other syntax stays strict. Where a newer NightConfig rejects such a
// file, the loader itself reports it.
function parseModsToml(source: string) {
  try { return parse(source); } catch (err) {
    let out = '', i = 0, state: 'none' | 'basic' | 'literal' | 'comment' = 'none';
    while (i < source.length) {
      const triple = source.slice(i, i + 3);
      if (state === 'none' && (triple === '"""' || triple === "'''")) {
        const end = source.indexOf(triple, i + 3);
        if (end === -1) throw err;
        out += source.slice(i, end + 3); i = end + 3; continue;
      }
      const c = source[i];
      if (state === 'none') state = c === '"' ? 'basic' : c === "'" ? 'literal' : c === '#' ? 'comment' : 'none';
      else if (state === 'basic' && c === '\\') { out += source.slice(i, i + 2); i += 2; continue; }
      else if (state === 'basic' && (c === '\n' || c === '\r')) { out += c === '\n' ? '\\n' : '\\r'; i++; continue; }
      else if ((state === 'basic' && c === '"') || (state === 'literal' && c === "'") || (state === 'comment' && c === '\n')) state = 'none';
      out += c; i++;
    }
    try { return parse(out); } catch { throw err; }
  }
}

// Fabric uses a semver *superset*, not npm ranges: arbitrary numeric component
// counts, exact partial versions, empty prereleases, and ^0.x means <1.0-.
// https://wiki.fabricmc.net/documentation:fabric_mod_json_spec#versionrange
function fabricVersion(value: string) {
  const match = value.match(/^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]*))?(?:\+.*)?$/);
  return match ? { numbers: match[1].split('.').map(BigInt), pre: match[2] } : undefined;
}
function compareFabric(a: string, b: string): number | undefined {
  if (a === b) return 0;
  const aa = fabricVersion(a), bb = fabricVersion(b);
  if (!aa || !bb) return undefined;
  for (let i = 0; i < Math.max(aa.numbers.length, bb.numbers.length); i++) {
    const x = aa.numbers[i] ?? 0n, y = bb.numbers[i] ?? 0n;
    if (x !== y) return x > y ? 1 : -1;
  }
  if (aa.pre === bb.pre) return 0;
  if (aa.pre === undefined) return 1;
  if (bb.pre === undefined) return -1;
  if (aa.pre === '') return -1;
  if (bb.pre === '') return 1;
  const ap = aa.pre.split('.'), bp = bb.pre.split('.');
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    if (ap[i] === undefined) return -1;
    if (bp[i] === undefined) return 1;
    if (ap[i] === bp[i]) continue;
    const an = /^\d+$/.test(ap[i]), bn = /^\d+$/.test(bp[i]);
    if (an && bn) { const x = BigInt(ap[i]), y = BigInt(bp[i]); if (x !== y) return x > y ? 1 : -1; continue; }
    if (an !== bn) return an ? -1 : 1;
    return ap[i] > bp[i] ? 1 : -1;
  }
  return 0;
}
function matchesFabric(version: string, range: string): boolean | undefined {
  const results = range.split(/\s+/).map(token => {
    if (token === '*') return true;
    const predicate = token.match(/^(>=|<=|>|<|=|\^|~)?(.+)$/);
    if (!predicate) return undefined;
    const op = predicate[1] ?? '=', reference = predicate[2];
    const wildcard = reference.match(/^(\d+(?:\.\d+)*)\.[xX*](?:\.[xX*])*$/);
    if (wildcard) {
      if (op !== '=') return undefined;
      const parsed = fabricVersion(version), prefix = wildcard[1].split('.').map(BigInt);
      return parsed ? prefix.every((v, i) => (parsed.numbers[i] ?? 0n) === v) : undefined;
    }
    const compared = compareFabric(version, reference);
    if (compared === undefined) return undefined;
    if (op === '=') return compared === 0;
    if (op === '>=') return compared >= 0;
    if (op === '<=') return compared <= 0;
    if (op === '>') return compared > 0;
    if (op === '<') return compared < 0;
    const base = fabricVersion(reference);
    if (!base) return undefined;
    const bound = op === '^' ? `${base.numbers[0] + 1n}-` : `${base.numbers[0]}.${(base.numbers[1] ?? 0n) + 1n}-`;
    return compared >= 0 && compareFabric(version, bound)! < 0;
  });
  return results.includes(false) ? false : results.includes(undefined) ? undefined : true;
}

// Support numeric Maven versions and the common dotted qualifier form used by
// Connector (1.0.0-beta.18+1.20.1). Other Maven syntax stays unknown rather than
// being interpreted as semver: Maven does not discard the suffix after '+'.
function compareMaven(a: string, b: string): number | undefined {
  if (a === b) return 0;
  const parseVersion = (value: string) => value.toLowerCase().match(/^(\d+(?:\.\d+)*)(?:-(alpha|beta|milestone|rc|snapshot|sp)(?:\.(\d+))?)?(\+[0-9a-z.-]+)?$/);
  const aa = parseVersion(a), bb = parseVersion(b);
  if (!aa || !bb) return undefined;
  if ([aa, bb].some(v => v[2] && !v[3] && v[4])) return undefined;
  const an = aa[1].split('.').map(BigInt), bn = bb[1].split('.').map(BigInt);
  for (let i = 0; i < Math.max(an.length, bn.length); i++) {
    if ((an[i] ?? 0n) !== (bn[i] ?? 0n)) return (an[i] ?? 0n) > (bn[i] ?? 0n) ? 1 : -1;
  }
  const qualifiers = ['alpha', 'beta', 'milestone', 'rc', 'snapshot', '', 'sp'];
  const aq = qualifiers.indexOf(aa[2] ?? ''), bq = qualifiers.indexOf(bb[2] ?? '');
  // A '+' suffix immediately after a numeric release is an unknown Maven
  // qualifier, which sorts after the known qualifiers, including 'sp'.
  const ar = !aa[2] && aa[4] ? qualifiers.length : aq;
  const br = !bb[2] && bb[4] ? qualifiers.length : bq;
  if (ar !== br) return ar > br ? 1 : -1;
  const ap = BigInt(aa[3] ?? '0'), bp = BigInt(bb[3] ?? '0');
  if (ap !== bp) return ap > bp ? 1 : -1;
  if (aa[4] === bb[4]) return 0;
  // An extra unknown qualifier sorts after the same version without it.
  if (!aa[4] || !bb[4]) return aa[4] ? 1 : -1;
  return undefined;
}

// Undefined means the loader has a version syntax we cannot confidently compare.
// Never treat an unknown comparison as permission to install a downloaded JAR.
export function matches(version: string, range: string | string[], kind: Requirement['kind']): boolean | undefined {
  if (Array.isArray(range)) {
    const results = range.map(r => matches(version, r, kind));
    return results.includes(true) ? true : results.includes(undefined) ? undefined : false;
  }
  range = range.trim();
  if (!range || range === '*' || range === '(,)') return true;
  if (kind === 'fabric') {
    return matchesFabric(version, range);
  }
  range = range.replace(/\s/g, '');
  const intervals = range.match(/[[(][^\[\]()]*[\])]/g);
  // Maven's unbracketed version is a recommendation, not a hard restriction.
  if (!intervals) return /^[^\[\]()]+$/.test(range) ? true : undefined;
  if (intervals.join(',') !== range.replace(/\s/g, '')) return undefined;
  const results = intervals.map(interval => {
    const parts = interval.slice(1, -1).split(',').map(s => s.trim());
    if (parts.length === 1) {
      const result = compareMaven(version, parts[0]);
      return interval.startsWith('[') && interval.endsWith(']') && result !== undefined ? result === 0 : undefined;
    }
    // Malformed, e.g. Distant Horizons' "[1.20, 1.20.1,)": leave it to the loader.
    if (parts.length > 2) return undefined;
    const low = parts[0] ? compareMaven(version, parts[0]) : 1;
    const high = parts[1] ? compareMaven(version, parts[1]) : -1;
    if (low === undefined || high === undefined) return undefined;
    return (low > 0 || (low === 0 && interval[0] === '[')) && (high < 0 || (high === 0 && interval.endsWith(']')));
  });
  return results.includes(true) ? true : results.includes(undefined) ? undefined : false;
}

// Forge up to Minecraft 1.12.2 describes mods in mcmod.info and never reads
// META-INF/mods.toml. Many 1.12.2 jars still ship a mods.toml left over from a
// newer port (RLCraft has several, one declaring Minecraft [1.13.2]), so their
// requirements are meaningless on the pack they are actually installed in.
export function hasLegacyForgeMetadata(buffer: Buffer): boolean {
  let found = false;
  unzipSync(buffer, { filter(entry) { if (entry.name === 'mcmod.info') found = true; return false; } });
  return found;
}
export function isLegacyMinecraft(version: string): boolean {
  const minor = version.match(/^1\.(\d+)(?:\D|$)/)?.[1];
  return minor !== undefined && Number(minor) < 13;
}

export function readMods(buffer: Buffer, file: string, preferred?: Loader, includeDisabled = false): Mod[] {
  let nestedCount = 0;
  function read(data: Buffer, label: string, embedded: boolean, depth: number): Mod[] {
    if (depth > 8 || ++nestedCount > MAX_NESTED) throw new Error(`Too many embedded JARs in ${file}`);
    // Inspect only the requested entry in memory. Shaded mod JARs can contain
    // duplicate licenses/resources; these must not prevent metadata inspection.
    // Duplicates of entries we actually consume are ambiguous and rejected,
    // unless they are byte-identical (Terraform 1.0.2 in Better MC [FORGE]).
    // Pack extraction continues to use adm-zip's stricter archive-wide checks.
    function entryData(name: string, limit: number): Buffer | undefined {
      const nth = (wanted: number) => {
        let count = 0;
        const entries = unzipSync(data, { filter(entry) {
          if (entry.name !== name || count++ !== wanted) return false;
          if (entry.originalSize > limit || (entry.compression === 0 && entry.size > limit)) throw new Error(`Oversized ${name} in ${label}`);
          return true;
        } });
        return { count, content: entries[name] };
      };
      const { count, content } = nth(0);
      if (!count) return undefined;
      if (content.length > limit) throw new Error(`Oversized ${name} in ${label}`);
      const found = Buffer.from(content);
      if (count > 2 || (count === 2 && !found.equals(nth(1).content))) throw new Error(`Duplicate entry ${name} in ${label}`);
      return found;
    }
    function text(name: string): string | undefined {
      return entryData(name, MAX_METADATA)?.toString('utf8');
    }
    const mods: Mod[] = [];
    const nested = new Map<string, boolean>();
    const required = new Set<string>();
    // Manifest attributes may wrap onto continuation lines. Only the main
    // section describes this JAR; named entry sections must not override it.
    const manifest = (text('META-INF/MANIFEST.MF') ?? '').replace(/\r?\n /g, '').split(/\r?\n\r?\n/)[0];
    const neo = text('META-INF/neoforge.mods.toml');
    const forge = text('META-INF/mods.toml');
    const fabric = text('fabric.mod.json');
    // Universal JARs can ship all three descriptors. Read the one the active
    // loader uses; the presence of NeoForge metadata does not make a Forge
    // descriptor inactive (e.g. Necronomicon 1.6.0).
    const useNeo = !!neo && !(preferred === 'forge' && forge);
    if ((neo || forge) && !(preferred === 'fabric' && fabric)) {
      const meta = parseModsToml(useNeo ? neo! : forge!) as any;
      if (meta.clientSideOnly === true) return [];
      const loader: Loader = useNeo ? 'neoforge' : 'forge';
      const implementation = manifest.match(/^Implementation-Version:\s*(.+)$/m)?.[1]?.trim();
      for (const mod of meta.mods ?? []) {
        if (typeof mod.modId !== 'string') continue;
        const reqs: Requirement[] = [], conflicts: Requirement[] = [];
        for (const dep of meta.dependencies?.[mod.modId] ?? []) {
          if (String(dep.side).toUpperCase() === 'CLIENT') continue;
          const req = { id: dep.modId, range: dep.versionRange ?? '*', kind: 'maven' as const, owner: mod.modId };
          if (dep.mandatory === true || dep.type === 'required') reqs.push(req);
          if (dep.type === 'incompatible') conflicts.push(req);
        }
        mods.push({ id: mod.modId, version: String(mod.version ?? '').replace('${file.jarVersion}', implementation ?? '${file.jarVersion}'), requirements: reqs, conflicts, file, origin: label, loader, embedded });
        // Forgified Fabric API provides "fabric" and "fabric-api" this way.
        const { version } = mods[mods.length - 1];
        for (const id of Array.isArray(mod.provides) ? mod.provides : []) {
          if (typeof id === 'string') mods.push({ id, version, requirements: [], conflicts: [], file, origin: label, loader, embedded });
        }
      }
    } else if (fabric) {
      const meta = parseFabricMetadata(fabric);
      const serverDisabled = meta.environment === 'client' || (Array.isArray(meta.environment) && !meta.environment.some((e: string) => e === '*' || e === 'server'));
      if (serverDisabled && !includeDisabled) return [];
      const requirements = (deps: Record<string, string | string[]> = {}) => Object.entries(deps).map(([id, range]) => ({ id, range, kind: 'fabric' as const, owner: meta.id }));
      if (typeof meta.id === 'string') {
        mods.push({ id: meta.id, version: String(meta.version), requirements: serverDisabled ? [] : requirements(meta.depends), conflicts: serverDisabled ? [] : requirements(meta.breaks), file, origin: label, loader: 'fabric', embedded, serverDisabled, schemaVersion: meta.schemaVersion ?? 0 });
        for (const id of meta.provides ?? []) mods.push({ id, version: String(meta.version), requirements: [], conflicts: [], file, origin: label, loader: 'fabric', embedded, serverDisabled, schemaVersion: meta.schemaVersion ?? 0 });
      }
      if (serverDisabled) return mods;
      for (const jar of meta.jars ?? []) nested.set(jar.file, true);
    }
    if (((neo || forge) && !(preferred === 'fabric' && fabric)) || !fabric) {
      const jarjar = text('META-INF/jarjar/metadata.json');
      if (jarjar) for (const jar of JSON.parse(jarjar).jars ?? []) nested.set(jar.path, true);
      // Connector is a service wrapper: its primary mod is declared here,
      // outside standard jarjar metadata, and can itself bundle libraries.
      const payload = manifest.match(/^Embedded-Dependencies-Mod:\s*(.+)$/mi)?.[1]?.trim();
      if (payload) { nested.set(payload, embedded); required.add(payload); }
    }
    for (const [name, nestedEmbedded] of nested) {
      const entry = entryData(name, 128 * 1024 * 1024);
      // Loaders skip a declared nested jar that is not in the file (Fantasy MC
      // Fabric's Unstructured names one that was renamed). A Connector wrapper
      // without its mod payload is broken. Oversized entries always throw.
      if (!entry) {
        if (required.has(name)) throw new Error(`Missing or oversized embedded JAR ${name} in ${label}`);
        continue;
      }
      mods.push(...read(entry, `${label}!/${name}`, nestedEmbedded, depth + 1));
    }
    return mods;
  }
  return read(buffer, file, false, 0);
}

async function optionalText(file: string) {
  try { return await fs.readFile(file, 'utf8'); }
  catch (err: any) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined; throw err; }
}

export async function detectModRuntime(root: string): Promise<Runtime | undefined> {
  // Installed Forge args are authoritative after the pack's first launch.
  for (const [loader, lib] of [['neoforge', 'net/neoforged/neoforge'], ['forge', 'net/minecraftforge/forge']] as const) {
    const dir = path.join(root, 'libraries', lib);
    let versions: string[] = [];
    try { versions = await fs.readdir(dir); } catch (err: any) { if (err.code !== 'ENOENT') throw err; }
    if (versions.length === 1) {
      const args = await optionalText(path.join(dir, versions[0], 'unix_args.txt'));
      const minecraft = args?.match(/--fml\.mcVersion\s+["']?([^\s"']+)/)?.[1] ?? (loader === 'forge' ? versions[0].split('-')[0] : undefined);
      if (minecraft) return { minecraft, loader, loaderVersion: loader === 'forge' ? versions[0].split('-')[1] : versions[0] };
    }
  }
  for (const dir of [root, path.dirname(root)]) {
    const vars = await optionalText(path.join(dir, 'variables.txt'));
    if (vars) {
      const value = (key: string) => vars.match(new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*["']?([^\\s"'#]+)`, 'mi'))?.[1];
      const loader = value('MODLOADER')?.toLowerCase();
      const minecraft = value('MINECRAFT_VERSION');
      if (minecraft && (loader === 'forge' || loader === 'neoforge' || loader === 'fabric')) return { minecraft, loader, loaderVersion: value('MODLOADER_VERSION') };
    }
    const manifest = await optionalText(path.join(dir, 'manifest.json'));
    if (manifest) {
      const mc = JSON.parse(manifest).minecraft;
      const id = mc?.modLoaders?.find((l: any) => l.primary)?.id ?? mc?.modLoaders?.[0]?.id;
      const match = id?.match(/^(forge|neoforge|fabric)-(.+)$/);
      if (mc?.version && match) return { minecraft: mc.version, loader: match[1], loaderVersion: match[2] };
    }
    const index = await optionalText(path.join(dir, 'modrinth.index.json'));
    if (index) {
      const deps = JSON.parse(index).dependencies ?? {};
      for (const [key, loader] of [['forge', 'forge'], ['neoforge', 'neoforge'], ['fabric-loader', 'fabric']] as const) {
        if (deps.minecraft && deps[key]) return { minecraft: deps.minecraft, loader, loaderVersion: deps[key] };
      }
    }
  }
  const launcher = await optionalText(path.join(root, 'fabric-server-launcher.properties'));
  const fabric = launcher?.match(/fabric-server-mc\.([\w.+-]+)-loader\.([\w.+-]+)-launcher\./);
  if (fabric) return { minecraft: fabric[1], loader: 'fabric', loaderVersion: fabric[2] };
  // Before the first start, many packs only carry the loader installer or a
  // start script that downloads it (DeceasedCraft ships
  // forge-1.20.1-47.4.0-installer.jar; ATM9's startserver.sh sets
  // FORGE_VERSION=47.4.0 and fetches forge-1.20.1-$FORGE_VERSION-installer.jar).
  for (const dir of [root, path.dirname(root)]) {
    let names: string[] = [];
    try { names = (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name); }
    catch (err: any) { if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err; }
    for (const name of names) {
      const forge = name.match(/^forge-(1\.\d+(?:\.\d+)?)-(\d+\.\d+\.\d+)-installer\.jar$/);
      if (forge) return { minecraft: forge[1], loader: 'forge', loaderVersion: forge[2] };
      const neo = name.match(/^neoforge-((20|21)\.(\d+)\.\d+(?:-beta)?)-installer\.jar$/);
      if (neo) return { minecraft: `1.${neo[2]}${neo[3] === '0' ? '' : `.${neo[3]}`}`, loader: 'neoforge', loaderVersion: neo[1] };
    }
    for (const name of names.filter(n => n.toLowerCase().endsWith('.sh')).sort()) {
      const script = await optionalText(path.join(dir, name));
      const forgeVersion = script?.match(/^\s*(?:export\s+)?FORGE_VERSION=["']?(\d+\.\d+\.\d+)["']?\s*$/m)?.[1];
      const minecraft = script?.match(/forge-(1\.\d+(?:\.\d+)?)-(?:\$\{?FORGE_VERSION\}?|\d+\.\d+\.\d+)/)?.[1];
      if (forgeVersion && minecraft) return { minecraft, loader: 'forge', loaderVersion: forgeVersion };
      const neoVersion = script?.match(/^\s*(?:export\s+)?NEOFORGE_VERSION=["']?((20|21)\.(\d+)\.\d+(?:-beta)?)["']?\s*$/m);
      if (neoVersion) return { minecraft: `1.${neoVersion[2]}${neoVersion[3] === '0' ? '' : `.${neoVersion[3]}`}`, loader: 'neoforge', loaderVersion: neoVersion[1] };
    }
  }
  return undefined;
}

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
type FabricDependencies = Record<string, string | string[]>;
export type FabricOverrides = Record<string, Record<string, FabricDependencies>>;

// Packs can correct a mod's declared dependencies for Fabric Loader (Medieval MC
// [FABRIC] MMC3 lifts several Minecraft 1.21 pins on 1.21.1). A malformed file is
// ignored here; Fabric Loader itself refuses to start with it.
// https://wiki.fabricmc.net/tutorial:dependency_overrides
export async function readFabricOverrides(root: string): Promise<FabricOverrides> {
  const source = await optionalText(path.join(root, 'config', 'fabric_loader_dependencies.json'));
  if (!source) return {};
  try {
    const data = parseFabricMetadata(source);
    return data?.version === 1 && data.overrides && typeof data.overrides === 'object' ? data.overrides : {};
  } catch { return {}; }
}

export function applyFabricOverrides(mods: Mod[], overrides: FabricOverrides): Mod[] {
  return mods.map(mod => {
    const entry = mod.loader === 'fabric' && !mod.serverDisabled && hasOwn(overrides, mod.id) ? overrides[mod.id] : undefined;
    if (!entry) return mod;
    const list = (deps: FabricDependencies = {}) => Object.entries(deps).map(([id, range]) => ({ id, range, kind: 'fabric' as const, owner: mod.id }));
    // A plain key replaces the declarations and suppresses "-" and "+".
    const apply = (declared: Requirement[], key: string) => entry[key] ? list(entry[key])
      : [...declared.filter(r => !hasOwn(entry[`-${key}`] ?? {}, r.id)), ...list(entry[`+${key}`])];
    return { ...mod, requirements: apply(mod.requirements, 'depends'), conflicts: apply(mod.conflicts, 'breaks') };
  });
}
