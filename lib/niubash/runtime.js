/** Select a pinned payload by its metadata; prepare its runtime copy lazily, once per process. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { NIUBASH_FACES, NIUBASH_WINUXCMD, niubashFacePath } from './faces.js';
import { reclaimPreparedNiubash, retirePreparedNiubash } from './prepared-cache.js';
import { NIUBASH_EXECUTION_DIRECTORIES, NIUBASH_HOME_PATH, NIUBASH_PACKAGE_PATH, NIUBASH_MANIFEST_SHA256, NIUBASH_PIN, expectNiubashFile, inspectNiubashTree, } from '../cli/niubash-payload.js';
import { dshHome, statePath } from '../paths.js';
const UNAVAILABLE = 'EXECUTOR_UNAVAILABLE:';
const unavailable = (detail) => new Error(`${UNAVAILABLE} Niubash payload is unusable: ${detail}. The complete pinned v1.5.0 portable tree must be present in the package (runtime/win32-x64/niubash); this is not a user authorization denial. Do not bypass confinement or fall back to another shell.`);
const asUnavailable = (error) => error instanceof Error && error.message.startsWith(UNAVAILABLE)
    ? error : unavailable(error instanceof Error ? error.message : String(error));
export function isNiubashExecutable(file) {
    return path.basename(file).toLowerCase() === 'niu.exe';
}
/**
 * The prepared-payload root for this deployment.
 *
 * The payload cannot run from the package when the package sits inside the
 * session workspace: a workspace-resident executable inherits the workspace's
 * sandbox labeling, which breaks the confinement precondition. A copy under
 * `DSH_HOME` is therefore prepared once per payload digest.
 */
export function niubashPreparedRoot(env = process.env) {
    return statePath(dshHome(env), 'shells', 'niubash-prepared', NIUBASH_MANIFEST_SHA256);
}
/** Mount-time selection: synchronous, read-only and content-free, so every mode may ask. */
export function selectNiubash(file) {
    try {
        if (!path.isAbsolute(file) || !isNiubashExecutable(file))
            throw Error('expected an absolute niu.exe path');
        return inspectNiubashTree(path.dirname(file));
    }
    catch (error) {
        throw asUnavailable(error);
    }
}
/** A prepared runtime is the payload plus these: argv0 faces of winuxcmd.exe and the shell's state directories. */
const GENERATED_FACES = NIUBASH_FACES.map(niubashFacePath).filter(name => !Object.hasOwn(NIUBASH_PIN.files, name));
const WINUXCMD_SIZE = NIUBASH_PIN.sizes[NIUBASH_WINUXCMD];
/** Metadata-only check of a prepared runtime; files the shell writes are never inspected. */
function inspectPreparedNiubash(target) {
    const file = inspectNiubashTree(target);
    for (const name of GENERATED_FACES)
        expectNiubashFile(target, name, WINUXCMD_SIZE);
    for (const name of NIUBASH_EXECUTION_DIRECTORIES) {
        if (!fs.lstatSync(path.join(target, name), { throwIfNoEntry: false })?.isDirectory())
            throw Error(`Incomplete Niubash state directory: ${name}`);
    }
    return file;
}
/** Windows scanners can briefly hold a new executable without delete sharing. Only this
 * publication rename backs off (10 s at most); preparation and commands are never retried.
 * False means a racing preparer published the target first.
 */
export async function publishNiubashVersion(from, to, { platform = process.platform, rename = fs.promises.rename, now = Date.now, wait = sleep, } = {}) {
    const deadline = now() + 10_000;
    for (let delay = 50;; delay = Math.min(delay * 2, 1000)) {
        try {
            await rename(from, to);
            return true;
        }
        catch (error) {
            if (fs.existsSync(to))
                return false;
            const remaining = deadline - now();
            if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code ?? '') || remaining <= 0) {
                throw new Error(`${UNAVAILABLE} Niubash version publication rename failed (${from} -> ${to}): ${error instanceof Error ? error.message : String(error)}`);
            }
            await wait(Math.min(delay, remaining));
        }
    }
}
/** Reuse or build one version outside the package and workspace, sharing no inode with the source.
 * A damaged version is moved aside and rebuilt once. Independent processes publish by directory
 * rename; the loser uses the winner's tree.
 */
export async function prepareNiubashVersion(source, target, { retireOthers = true } = {}) {
    inspectNiubashTree(source);
    let damage, broken, scratch, file;
    try {
        if (fs.existsSync(target)) {
            try {
                return file = inspectPreparedNiubash(target);
            }
            catch (error) {
                // A bashPath naming the prepared root itself has no separate source to rebuild from.
                if (path.resolve(source) === target)
                    throw error;
                damage = error instanceof Error ? error : new Error(String(error));
                const aside = `${target}.broken-${randomUUID()}`;
                try {
                    if (!await publishNiubashVersion(target, aside))
                        throw Error(`Could not move damaged prepared version aside: ${target}`);
                    broken = aside;
                }
                catch (renameError) {
                    // A concurrent repair may already have retired the same damaged version.
                    if (fs.existsSync(target))
                        throw renameError;
                }
            }
        }
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        scratch = await fs.promises.mkdtemp(`${target}.stage-`);
        return file = await buildNiubashVersion(source, target, scratch);
    }
    catch (error) {
        if (damage)
            throw new Error(`${UNAVAILABLE} Niubash prepared runtime repair failed: existing version: ${damage.message}; fresh preparation: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
    }
    finally {
        if (file && retireOthers)
            reclaimPreparedNiubash(target);
        else {
            if (scratch && fs.existsSync(scratch) && !retirePreparedNiubash(scratch))
                console.error(`dsh-niubash-shell: could not retire Niubash preparation scratch ${scratch}`);
            if (broken && !retirePreparedNiubash(broken))
                console.error(`dsh-niubash-shell: could not retire damaged Niubash prepared version ${broken}`);
        }
    }
}
async function buildNiubashVersion(source, target, scratch) {
    try {
        for (const name of [...NIUBASH_PIN.directories, ...NIUBASH_EXECUTION_DIRECTORIES]) {
            await fs.promises.mkdir(path.join(scratch, name), { recursive: true });
        }
        for (const name of Object.keys(NIUBASH_PIN.files))
            await fs.promises.copyFile(path.join(source, name), path.join(scratch, name));
        const winuxcmd = path.join(scratch, NIUBASH_WINUXCMD);
        for (const name of GENERATED_FACES) {
            try {
                await fs.promises.link(winuxcmd, path.join(scratch, name));
            }
            catch {
                await fs.promises.copyFile(winuxcmd, path.join(scratch, name));
            }
        }
        if (!await publishNiubashVersion(scratch, target))
            return inspectPreparedNiubash(target);
        return path.join(target, NIUBASH_PIN.executable);
    }
    catch (error) {
        // A winning preparer can retire our unfinished scratch after publishing the same version.
        if (fs.existsSync(target))
            return inspectPreparedNiubash(target);
        throw error;
    }
}
/** One preparation per target per process; later calls cost one existence check. */
const versions = new Map();
function preparedVersion(source, target) {
    const known = versions.get(target);
    if (known && (!known.ready || fs.existsSync(path.join(target, NIUBASH_PIN.executable))))
        return known.work;
    // Profiles with different pins share DSH_HOME: one may retire ours. Recover without evicting theirs.
    const entry = { ready: false, work: prepareNiubashVersion(source, target, { retireOthers: known === undefined }) };
    entry.work.then(() => { entry.ready = true; }, () => { if (versions.get(target) === entry)
        versions.delete(target); });
    versions.set(target, entry);
    return entry.work;
}
function runtime(file, inheritedPath) {
    const root = path.dirname(file);
    return { file, env: { NIU_ROOT: path.join(root, 'winuxcmd'),
            WINUXCMD_PATH: path.join(root, NIUBASH_WINUXCMD), NIU_SKIP_WINUXCMD_ACTIVATION: '1',
            PATH: [root, path.join(root, 'bin'), path.join(root, 'winuxcmd/usr/bin'), path.join(root, 'winuxcmd/bin'), inheritedPath].filter(Boolean).join(path.delimiter) } };
}
function inside(candidate, base) {
    const relative = path.relative(base, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
/** Resolve missing prepared roots through their existing parent for the workspace boundary. */
async function physicalPath(file) {
    try {
        return await fs.promises.realpath(file);
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        const parent = path.dirname(file);
        return parent === file ? file : path.join(await physicalPath(parent), path.basename(file));
    }
}
/** Command-time runtime for a selected payload. Host workspace labeling must never reach an
 * executable through the workspace or a junction into it, so the prepared root is checked first.
 */
export async function prepareNiubash(selected, inheritedPath = process.env.PATH ?? process.env.Path ?? '', signal, { workspaceRoot, env = process.env } = {}) {
    signal.throwIfAborted();
    if (!path.isAbsolute(selected) || !isNiubashExecutable(selected))
        throw unavailable('expected an absolute niu.exe path');
    const source = path.dirname(selected), target = niubashPreparedRoot(env);
    if (workspaceRoot && (inside(target, path.resolve(workspaceRoot)) || inside(await physicalPath(target), await physicalPath(workspaceRoot)))) {
        throw unavailable('the prepared payload must be outside the session workspace; move DSH_HOME outside the workspace');
    }
    let file;
    try {
        file = await preparedVersion(source, target);
    }
    catch (error) {
        throw asUnavailable(error);
    }
    signal.throwIfAborted();
    return runtime(file, inheritedPath);
}
export function niubashCandidates(bundleRoot, env) {
    const home = env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
    return [
        { file: path.join(home, NIUBASH_HOME_PATH, 'niu.exe'), source: 'provisioned' },
        { file: path.join(bundleRoot, NIUBASH_PACKAGE_PATH, 'niu.exe'), source: 'bundled' },
    ];
}
