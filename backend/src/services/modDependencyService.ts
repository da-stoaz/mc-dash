// SPDX-License-Identifier: AGPL-3.0-only

import fs from 'fs/promises';
import path from 'path';
import { UserFacingError } from '../apiErrors';
import { logger } from '../logger';
import { applyFabricOverrides, detectModRuntime, hasLegacyForgeMetadata, isLegacyMinecraft, Loader, matches, Mod, readFabricOverrides, readMods, Requirement, Runtime } from './modMetadata';
import { Artifact, DependencySources } from './modDependencySources';

const BUILTINS = new Set(['minecraft', 'java', 'forge', 'neoforge', 'fabricloader', 'quilt_loader']);
// The loaders' own VersionSupportMatrix: older versions whose constraints they
// also accept. Mirror these exact entries, not arbitrary patch versions.
// NeoForge: FancyModLoader 4.0.42 (e.g. Additional Lights in ATM10). Forge:
// branches 1.16.x (Astral Sorcery in ATM6), 1.19.2 (Simply Swords) and 1.20.1.
// Without this, packs pass before the installer creates unix_args.txt but fail
// preflight on their next start.
const VERSION_ALIASES: Record<string, Record<string, string[]>> = {
  'neoforge 1.21.1': { minecraft: ['1.21'], neoforge: ['21.0.166'] },
  'forge 1.16.4': { minecraft: ['1.16.3', '1.16.4'], forge: ['34.1.42', '35.1.37'] },
  'forge 1.16.5': { minecraft: ['1.16.3', '1.16.4'], forge: ['34.1.42', '35.1.37'] },
  'forge 1.19.2': { minecraft: ['1.19.1'], forge: ['42.0.9'] },
  'forge 1.20.1': { forge: ['47.1.79'] },
};
type Addition = { artifact: Artifact; staged: string; mods: Mod[]; bytes: number };
export type DependencyResult = { installed: string[] };

function problem(message: string): never {
  throw new UserFacingError({
    error: 'Mod dependency check failed', code: 'MOD_DEPENDENCY_UNRESOLVED', status: 422,
    reason: message, details: `${message} Install the dependency manually in mods/ or correct the pack and try again. Existing mods were preserved.`,
  });
}

// Without a detectable runtime, the loader most mods are built for decides
// which ones count. Cursed Walking has one Fabric-only jar among 207 Forge mods;
// Forge ignores it, so its Fabric API requirement is irrelevant.
function dominantLoader(mods: Mod[]): Loader | undefined {
  const top = mods.filter(m => !m.embedded);
  return (['forge', 'neoforge', 'fabric'] as const).find(loader => top.filter(m => m.loader === loader).length * 2 > top.length);
}

// Connector's default globalModAliases: Forge ports that satisfy a Fabric mod's
// dependency under another ID. Their versions are not comparable, so Connector
// drops the version constraints and any breaks on them.
const CONNECTOR_ALIASES: Record<string, string> = { cloth_config: 'cloth-config2', playeranimator: 'player-animator' };
function withConnectorAliases(mods: Mod[]): Mod[] {
  const aliased = new Set(Object.entries(CONNECTOR_ALIASES).flat());
  return mods.flatMap(m => {
    if (m.loader === 'fabric') return [{ ...m, conflicts: m.conflicts.filter(c => !aliased.has(c.id)), requirements: m.requirements.map(r => aliased.has(r.id) ? { ...r, range: '*' } : r) }];
    const id = CONNECTOR_ALIASES[m.id];
    return id ? [m, { ...m, id, requirements: [], conflicts: [] }] : [m];
  });
}

// Each downloaded JAR must satisfy *all* current requirements, not just the
// first mod that requested it. Backtracking handles new transitive constraints.
function nextMissing(mods: Mod[], runtime?: Runtime, strictFiles = new Set<string>()): Requirement[] | undefined {
  // Re-evaluate after each addition: installing Connector can enable Fabric
  // mods that were already present in the original Forge pack.
  const loader = runtime?.loader ?? dominantLoader(mods);
  if (loader) {
    const connector = mods.some(m => m.loader === 'forge' && m.id === 'connectormod');
    // Connector skips a Fabric mod whose ID a Forge mod already provides
    // (DeceasedCraft's lazyyyyy bundles a Fabric build of itself).
    const forgeIds = new Set(mods.filter(m => m.loader === 'forge' && !m.serverDisabled).map(m => m.id));
    mods = mods.filter(m => m.loader === loader || (connector && loader === 'forge' && m.loader === 'fabric' && !forgeIds.has(m.id)));
    if (connector && loader === 'forge') mods = withConnectorAliases(mods);
  }
  const disabled = mods.filter(m => m.serverDisabled);
  mods = mods.filter(m => !m.serverDisabled);
  // Fabric Loader treats jar-in-jar mods as optional: one whose dependencies
  // cannot be met is silently left out. Integration bundles rely on this
  // (Better MC [FABRIC]'s megane ships an AE2 module without AE2; BounceSMP
  // bundles a Minecraft 1.19 library in a 1.18.2 pack). Repeat, since dropping
  // one module can strand another. Not applied to Fabric mods under Connector.
  if (loader !== 'forge') {
    const installed = (id: string) => id === 'minecraft' ? runtime?.minecraft : id === 'fabricloader' ? runtime?.loaderVersion : undefined;
    const unmet = (mod: Mod, req: Requirement) => {
      if (BUILTINS.has(req.id)) {
        const version = installed(req.id);
        return version !== undefined && matches(version, req.range, req.kind) === false;
      }
      if (mods.some(m => m.id === req.id && m.origin !== mod.origin && matches(m.version, req.range, req.kind) !== false)) return false;
      // Same softening as below for client-only modules present but disabled.
      return !((mod.schemaVersion ?? 0) < 2 && disabled.some(m => m.id === req.id && matches(m.version, req.range, req.kind) === true));
    };
    for (;;) {
      const unloadable = new Set(mods.filter(m => m.loader === 'fabric' && m.embedded && m.requirements.some(r => unmet(m, r))).map(m => m.origin));
      if (!unloadable.size) break;
      mods = mods.filter(m => !unloadable.has(m.origin));
    }
  }
  // Loaders run one copy per mod ID, normally the newest. Older bundled copies
  // stay available to satisfy a requirement, but their own demands do not count
  // (BigChadGuys Plus bundles a Minecraft 1.18 Forge Config API Port 3.2.3
  // beside a top-level 8.0.3).
  const newer = (a: Mod, b: Mod) => (a.loader === 'fabric'
    ? matches(a.version, `>${b.version}`, 'fabric') : matches(a.version, `(${b.version},)`, 'maven')) === true;
  mods = mods.map(m => m.embedded && mods.some(o => o.id === m.id && o.origin !== m.origin && newer(o, m))
    ? { ...m, requirements: [], conflicts: [] } : m);
  const requirements = new Map<string, Requirement[]>();
  for (const mod of mods) {
    for (const conflict of mod.conflicts) {
      // Only one copy of each mod ID runs, so report a conflict only if every
      // available copy is in the range. (Better MC [FABRIC]: an embedded Cloth
      // Config 5.0.34 beside 6.2.62 must not trip REI's breaks "<6.2-".)
      const copies = mods.filter(m => m.id === conflict.id);
      const conflicting = (m: Mod) => {
        const result = matches(m.version, conflict.range, conflict.kind);
        return result === true || (result === undefined && (strictFiles.has(m.file) || strictFiles.has(mod.file)));
      };
      if (copies.length && copies.every(conflicting)) {
        throw new Error(`${mod.id} conflicts with ${conflict.id} ${JSON.stringify(conflict.range)}`);
      }
    }
    for (const req of mod.requirements) {
      // Fabric softens schema 0/1 dependencies when a matching version is
      // installed but disabled for this environment, and no active ID exists.
      // Keep absent modules and incompatible disabled versions unresolved.
      if (mod.loader === 'fabric' && (mod.schemaVersion ?? 0) < 2 &&
          !mods.some(m => m.id === req.id) &&
          disabled.some(m => m.id === req.id && matches(m.version, req.range, req.kind) === true)) continue;
      if (BUILTINS.has(req.id)) {
        const installed = req.id === 'minecraft' ? runtime?.minecraft : req.id === runtime?.loader || (req.id === 'fabricloader' && runtime?.loader === 'fabric') ? runtime?.loaderVersion : undefined;
        let match = installed ? matches(installed, req.range, req.kind) : undefined;
        const aliases = req.kind === 'maven' ? VERSION_ALIASES[`${runtime?.loader} ${runtime?.minecraft}`]?.[req.id] : undefined;
        if (aliases?.some(alias => matches(alias, req.range, req.kind) === true)) match = true;
        if (installed && (match === false || (match === undefined && strictFiles.has(mod.file)))) throw new Error(`${req.owner} requires ${req.id} ${JSON.stringify(req.range)}; pack uses ${installed}`);
        continue;
      }
      requirements.set(req.id, [...(requirements.get(req.id) ?? []), req]);
    }
  }
  const missing: Requirement[][] = [];
  for (const [id, reqs] of requirements) {
    const installed = mods.filter(m => m.id === id);
    if (!installed.length) { missing.push(reqs); continue; }
    // Unknown installed version expressions are left to the loader. They are
    // never sufficient to validate a newly downloaded candidate below.
    if (!installed.some(m => reqs.every(r => {
      const result = matches(m.version, r.range, r.kind);
      return strictFiles.has(m.file) || mods.some(owner => owner.id === r.owner && strictFiles.has(owner.file)) ? result === true : result !== false;
    }))) {
      throw new Error(`${reqs.map(r => `${r.owner} requires ${id} ${JSON.stringify(r.range)}`).join('; ')}; installed: ${installed.map(m => m.version).join(', ')}. Automatic replacement of existing mods is disabled`);
    }
  }
  return missing[0];
}

export async function ensureModDependencies(root: string, sources = new DependencySources()): Promise<DependencyResult> {
  const modsDir = path.join(root, 'mods');
  let entries;
  try {
    const stat = await fs.lstat(modsDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) problem('mods/ must be a regular directory');
    entries = await fs.readdir(modsDir, { withFileTypes: true });
  } catch (err: any) { if (err.code === 'ENOENT') return { installed: [] }; throw err; }
  const runtime = await detectModRuntime(root);
  let inventory: Mod[] = [];
  let jars = 0, legacyJars = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jar')) continue;
    const file = path.join(modsDir, entry.name);
    try {
      const buffer = await fs.readFile(file);
      jars++;
      if (hasLegacyForgeMetadata(buffer)) legacyJars++;
      inventory.push(...readMods(buffer, file, runtime?.loader, true));
    } catch (err: any) { problem(`Cannot inspect ${entry.name}: ${err.message}`); }
  }
  // Legacy Forge (Minecraft 1.12.2 and older) metadata is not understood here,
  // and stray mods.toml files in those jars report false missing dependencies.
  // Leave such packs to the loader. Without a detectable runtime, a pack whose
  // jars mostly carry mcmod.info is treated as legacy.
  if (runtime ? isLegacyMinecraft(runtime.minecraft) : legacyJars * 2 > jars) {
    logger.info({ root, runtime, jars, legacyJars }, 'Skipping mod dependency check for a legacy Forge pack');
    return { installed: [] };
  }
  // Universal JARs were read without knowing the loader; read them again for the
  // one this pack uses, so they count as installed.
  const loader = runtime ? undefined : dominantLoader(inventory);
  for (const file of new Set(loader && inventory.filter(m => !m.embedded && m.loader !== loader).map(m => m.file))) {
    inventory = [...inventory.filter(m => m.file !== file), ...readMods(await fs.readFile(file), file, loader, true)];
  }
  const overrides = await readFabricOverrides(root);
  inventory = applyFabricOverrides(inventory, overrides);
  let missing: Requirement[] | undefined;
  try { missing = nextMissing(inventory, runtime); } catch (err: any) { problem(err.message); }
  if (!missing) return { installed: [] }; // Complete packs work offline.
  if (!runtime) problem(`Missing ${missing[0].id}, but Minecraft version and loader could not be determined from the pack`);

  logger.info({ root, runtime, dependency: missing[0].id }, 'Resolving missing mod dependencies');
  const stage = await fs.mkdtemp(path.join(root, '.mc-dash-dependencies-'));
  const committed: string[] = [];
  let attempts = 0;
  let stagedBytes = 0;
  const downloads = new Map<string, Promise<Addition>>();
  async function solve(mods: Mod[], additions: Addition[]): Promise<Addition[]> {
    if (additions.length > 64 || attempts > 150) throw new Error('Dependency resolution limit reached');
    const reqs = nextMissing(mods, runtime, new Set(additions.map(a => a.staged)));
    if (!reqs) return additions;
    const req = reqs[0];
    // Use the requesting mod's loader for Fabric dependencies under Connector.
    const parents = mods.filter(m => reqs.some(r => r.owner === m.id));
    const target = { ...runtime!, loader: parents[0]?.loader ?? runtime!.loader };
    const errors: string[] = [];
    for await (const artifact of sources.candidates(req, target, parents)) {
      if (++attempts > 150) throw new Error('Dependency resolution limit reached');
      try {
        if (entries.some(e => e.name === artifact.filename) || additions.some(a => a.artifact.filename === artifact.filename)) throw new Error(`File already exists: ${artifact.filename}`);
        let pending = downloads.get(artifact.url);
        if (!pending) {
          pending = (async () => {
            const buffer = await sources.download(artifact);
            stagedBytes += buffer.length;
            if (stagedBytes > 512 * 1024 * 1024) throw new Error('Total dependency download size limit exceeded');
            const staged = path.join(stage, String(downloads.size));
            const found = applyFabricOverrides(readMods(buffer, staged, target.loader, true), overrides);
            await fs.writeFile(staged, buffer, { flag: 'wx' });
            return { artifact, staged, mods: found, bytes: buffer.length };
          })();
          downloads.set(artifact.url, pending);
        }
        const candidate = await pending;
        if (!candidate.mods.some(m => !m.serverDisabled && !m.embedded && m.loader === target.loader && m.id === req.id && reqs.every(r => matches(m.version, r.range, r.kind) === true))) {
          throw new Error(`${artifact.filename} does not provide ${req.id} with the required version and loader`);
        }
        const duplicate = candidate.mods.find(m => !m.serverDisabled && !m.embedded && mods.some(old => !old.serverDisabled && !old.embedded && old.id === m.id));
        if (duplicate) {
          const existing = mods.find(old => !old.embedded && old.id === duplicate.id)!;
          throw new Error(`${artifact.filename} would introduce duplicate mod ID ${duplicate.id}; already provided by ${path.basename(existing.file)} (${existing.loader}, ${existing.version})`);
        }
        if (additions.reduce((sum, a) => sum + a.bytes, candidate.bytes) > 256 * 1024 * 1024) throw new Error('Dependency download size limit exceeded');
        return await solve([...mods, ...candidate.mods], [...additions, candidate]);
      } catch (err: any) { errors.push(err.message); }
    }
    const description = reqs.map(r => `${r.owner} requires ${r.id} ${JSON.stringify(r.range)}`).join('; ');
    const detail = errors.slice(-3).join('; ') || sources.errors.slice(-2).join('; ') || 'No compatible verified download found';
    const message = `${description} (${target.loader}, Minecraft ${target.minecraft}). ${detail}`;
    throw new Error(message);
  }

  try {
    const additions = await solve(inventory, []);
    for (const addition of additions) {
      const dest = path.join(modsDir, addition.artifact.filename);
      // Hard-link creation is atomic and refuses to overwrite existing files.
      await fs.link(addition.staged, dest);
      committed.push(dest);
    }
    const report = additions.map(a => ({ filename: a.artifact.filename, source: a.artifact.source, hashes: a.artifact.hashes, mods: a.mods.filter(m => !m.embedded).map(m => ({ id: m.id, version: m.version })) }));
    const reportPath = path.join(stage, 'report.json');
    await fs.writeFile(reportPath, JSON.stringify({ checkedAt: new Date().toISOString(), runtime, installed: report }, null, 2) + '\n');
    await fs.rename(reportPath, path.join(root, '.mc-dash-dependencies.json'));
    logger.info({ root, installed: report }, 'Installed and verified missing mod dependencies');
    return { installed: additions.map(a => a.artifact.filename) };
  } catch (err: any) {
    await Promise.all(committed.map(file => fs.unlink(file)));
    problem(`${err.message}${process.env.CURSEFORGE_API_KEY ? '' : '. For additional CurseForge-only mods, configure CURSEFORGE_API_KEY'}`);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
