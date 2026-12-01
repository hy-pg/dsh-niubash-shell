/**
 * Remove this plugin's state directory (`<DSH_HOME>/dsh-niubash-shell`) when the
 * bundle is *uninstalled*, and only then.
 *
 * ## Why not an npm lifecycle script
 *
 * The obvious hook — `"uninstall": "..."` in package.json — does not run.
 * pnpm 11 (the package manager DSH drives for profile mutations) does not
 * execute a removed package's own `uninstall`/`preuninstall` scripts, verified
 * against this exact pnpm build. So the cleanup has to ride the plugin's own
 * teardown.
 *
 * ## Why teardown alone is not enough
 *
 * The cordis fiber disposes on three different events, and only one of them is
 * an uninstall:
 *
 *   · the host shuts down            → keep the cache, that is the whole point
 *   · the operator disables the row  → keep the cache, they will re-enable it
 *   · the bundle is removed          → delete the cache
 *
 * All three look identical from inside `effect(() => () => …)`. What tells them
 * apart is the profile manifest: `removeBundle` drops the package from
 * `dependencies`, while a disable only drops the `dsh.profile.bundles` row and
 * a shutdown changes nothing at all. Teardown therefore checks that manifest,
 * and only an absent dependency starts the purge.
 *
 * ## Why a detached watcher
 *
 * The state directory holds a running `niu.exe`, and Windows refuses to unlink a
 * loaded image. `removeBundle` also deletes the package directory *after*
 * publishing the reload, so at teardown time the package may still be there.
 * The watcher waits for the package directory to vanish, then retries the purge
 * until the image lock clears. It is spawned with `detached` + `unref` so the
 * host's exit does not cancel it, and it runs from an inline script so it
 * survives the package directory being deleted underneath it.
 *
 * @module dsh-niubash-shell/niubash/state-cleanup
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PACKAGE_ROOT, STATE_DIR, dshHome } from '../paths.js';

/** How long the watcher waits for the package directory to vanish before giving up. */
const UNINSTALL_GRACE_MS = 120_000;
/** How long the watcher keeps retrying the purge after the package directory is gone. */
const PURGE_DEADLINE_MS = 120_000;

/**
 * The inline watcher.
 *
 * Deliberately dependency-free and argument-driven: it must keep working after
 * the package that defines it has been removed from disk.
 */
const WATCHER_SOURCE = `
const fs = require('node:fs');
const [packageRoot, stateRoot, graceMs, purgeMs] = process.argv.slice(1);
const uninstallBy = Date.now() + Number(graceMs);
const purgeBy = () => Date.now() + Number(purgeMs);
const gone = (p) => { try { fs.statSync(p); return false; } catch { return true; } };
let deadline = 0;
function purge() {
    try { fs.rmSync(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    if (gone(stateRoot)) process.exit(0);
    if (Date.now() > deadline) process.exit(1);
    setTimeout(purge, 500);
}
function watch() {
    if (!gone(packageRoot)) {
        // Still installed: this was a disable, a reload or a shutdown.
        if (Date.now() > uninstallBy) process.exit(0);
        setTimeout(watch, 250);
        return;
    }
    deadline = purgeBy();
    purge();
}
watch();
`;

/** The state directory this plugin owns under the DSH home. */
export function stateRoot(env = process.env) {
    return path.join(dshHome(env), STATE_DIR);
}

/**
 * Walk up from the package root to the profile that owns it.
 *
 * A profile is identified by its manifest name (`dsh-profile-*`), which is what
 * `dsh plugin` writes. A development checkout has no such ancestor, and that is
 * the signal to leave the cache alone: someone running the plugin from a source
 * tree is not uninstalling it.
 *
 * @param {string} [packageRoot] - the installed package directory.
 * @returns {string | undefined} the profile directory, if there is one.
 */
export function profileDirOf(packageRoot = PACKAGE_ROOT) {
    let dir = path.resolve(packageRoot);
    for (let depth = 0; depth < 8; depth += 1) {
        try {
            const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
            if (typeof manifest?.name === 'string' && manifest.name.startsWith('dsh-profile-'))
                return dir;
        }
        catch {
            // No manifest here; keep walking.
        }
        const parent = path.dirname(dir);
        if (parent === dir)
            return undefined;
        dir = parent;
    }
    return undefined;
}

/**
 * Whether the owning profile still depends on this package.
 *
 * The dependency entry is the right signal, not the `bundles` selection:
 *
 *   · disable   → `bundles` drops the name, `dependencies` keeps it
 *   · uninstall → `removeBundle` drops *both*, and drops `dependencies` first
 *
 * So a deselected-but-still-installed row reads as installed here, which is
 * what keeps a disable from throwing away a 108 MB cache.
 *
 * A profile with no `dependencies` object at all is a real case, not a missing
 * one: pnpm deletes the field once the last dependency goes, so removing this
 * package from a profile that had only this package leaves `dependencies`
 * absent. That reads as "not installed".
 *
 * `undefined` is reserved for "the question does not apply" — no profile above
 * the package, or an unreadable manifest — which the caller treats as "leave
 * the cache alone".
 *
 * @param {string} name - the package name.
 * @param {string} [packageRoot] - the installed package directory.
 * @returns {boolean | undefined} dependency state, or undefined without a profile.
 */
export function packageStillInstalled(name, packageRoot = PACKAGE_ROOT) {
    const profile = profileDirOf(packageRoot);
    if (profile === undefined)
        return undefined;
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
        const dependencies = manifest?.dependencies;
        // pnpm drops the whole field when the last dependency is removed.
        if (dependencies === undefined || dependencies === null)
            return false;
        if (typeof dependencies !== 'object' || Array.isArray(dependencies))
            return undefined;
        return Object.hasOwn(dependencies, name);
    }
    catch {
        return undefined;
    }
}

/**
 * Spawn the detached watcher.
 *
 * Electron hosts run their own binary as `process.execPath`; `ELECTRON_RUN_AS_NODE`
 * turns it back into a plain Node runtime for this child.
 *
 * @param {string} packageRoot - the directory whose disappearance means uninstall.
 * @param {string} target - the state directory to purge.
 * @returns {boolean} whether the watcher was started.
 */
function spawnWatcher(packageRoot, target) {
    try {
        const child = spawn(process.execPath, [
            '-e', WATCHER_SOURCE,
            packageRoot, target,
            String(UNINSTALL_GRACE_MS), String(PURGE_DEADLINE_MS),
        ], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });
        child.unref();
        return true;
    }
    catch {
        return false;
    }
}

/**
 * Schedule the uninstall purge, if this teardown really is an uninstall.
 *
 * Called from the plugin's dispose path. Never throws: a failed cleanup is a
 * leftover directory, not a reason to break the host's shutdown.
 *
 * @param {object} [options] - overrides for tests.
 * @param {string} [options.name] - the bundle name.
 * @param {string} [options.packageRoot] - the installed package directory.
 * @param {string} [options.target] - the state directory.
 * @param {NodeJS.ProcessEnv} [options.env] - the environment to read the DSH home from.
 * @returns {'absent' | 'kept' | 'deferred'} what was decided.
 */
export function scheduleStateCleanup({ name = 'dsh-niubash-shell', packageRoot = PACKAGE_ROOT, target = stateRoot(), env = process.env } = {}) {
    void env;
    if (!fs.existsSync(target))
        return 'absent';
    // A development checkout, or a profile that still depends on the package:
    // the teardown is a reload, a disable or a shutdown. Keep the 108 MB cache.
    if (packageStillInstalled(name, packageRoot) !== false)
        return 'kept';
    if (!spawnWatcher(packageRoot, target))
        return 'kept';
    return 'deferred';
}
