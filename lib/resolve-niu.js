/**
 * Resolve the bundled Niubash payload for this deployment.
 *
 * Resolution is deliberately narrow: this plugin ships exactly one payload, so
 * the ladder has no rungs to fall back through. An explicit `niuPath` is
 * authoritative — when it is unusable the shell reports `available: false`
 * instead of quietly running a different executable, because a session that
 * silently executes something other than the pinned Bash would make every
 * sandbox fact the host reports a lie.
 *
 * @module dsh-niubash-shell/resolve-niu
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNiubashExecutable, niubashCandidates, selectNiubash } from './niubash/runtime.js';

/** The package root, from this module's own URL. */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** One reason, as text. */
function errorMessageOf(error) {
    return String(typeof error === 'object' && error !== null && 'message' in error ? error.message ?? error : error);
}

/**
 * Resolve one usable `niu.exe`, preferring the provisioned copy over the bundled one.
 *
 * @param {object} [options] - resolution inputs.
 * @param {string} [options.configured] - an explicit `niuPath` from the row config.
 * @param {NodeJS.ProcessEnv} [options.env] - the environment to read.
 * @param {string} [options.platform] - `process.platform`.
 * @returns {{available: boolean, file: string|undefined, source: string, detail: string}} the resolution.
 */
export function resolveNiuShell({ configured, env = process.env, platform = process.platform } = {}) {
    if (platform !== 'win32') {
        return {
            available: false,
            file: undefined,
            source: 'platform',
            detail: `the bundled Niubash payload is the Windows build; ${platform} is not supported by this package.`,
        };
    }
    if (configured !== undefined) {
        if (!path.isAbsolute(configured))
            return { available: false, file: undefined, source: 'config', detail: `niuPath must be absolute: ${configured}` };
        if (!isNiubashExecutable(configured))
            return { available: false, file: undefined, source: 'config', detail: `niuPath must name niu.exe: ${configured}` };
        if (!fs.existsSync(configured))
            return { available: false, file: undefined, source: 'config', detail: `the configured niu.exe does not exist: ${configured}` };
        try {
            selectNiubash(configured);
        }
        catch (error) {
            return { available: false, file: undefined, source: 'config', detail: errorMessageOf(error) };
        }
        return { available: true, file: configured, source: 'config', detail: 'configured niu.exe' };
    }
    // Provisioned copy first, then the payload shipped inside this package — the
    // same order the original ladder used, so an operator who provisioned a
    // repaired copy keeps using it after an upgrade.
    const candidates = niubashCandidates(PACKAGE_ROOT, env);
    const failures = [];
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate.file)) {
            failures.push(`${candidate.source}: missing`);
            continue;
        }
        try {
            selectNiubash(candidate.file);
            return { available: true, file: candidate.file, source: candidate.source, detail: `Niubash payload (${candidate.source})` };
        }
        catch (error) {
            failures.push(`${candidate.source}: ${errorMessageOf(error)}`);
        }
    }
    return {
        available: false,
        file: undefined,
        source: 'bundled',
        detail: `no complete Niubash payload was found (${failures.join('; ')}).`,
    };
}
