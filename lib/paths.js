/**
 * Package-wide locations: the installed package root, the DSH home, and the one
 * directory this plugin owns inside it.
 *
 * @module dsh-niubash-shell/paths
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Package root (`lib/`'s parent). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The directory this plugin owns under the DSH home.
 *
 * A single constant on purpose. The transplanted code spelled this `dsh-ops`,
 * which (a) collided with the upstream plugin's own state directory and (b) read
 * as abandoned leftovers to anyone inspecting `~/.dsh`. Everything this plugin
 * writes at runtime — prepared payload copies, Bash IPC generations, ACL backup
 * receipts, the index cache — lives under this name, so the plugin's state can
 * be found, inspected and removed as one unit.
 */
export const STATE_DIR = 'dsh-niubash-shell';

/**
 * The DSH home directory this deployment uses.
 * @param {NodeJS.ProcessEnv} [env] - the environment to read.
 * @returns {string} the absolute DSH home.
 */
export function dshHome(env = process.env) {
    return env.DSH_HOME && env.DSH_HOME.trim() !== ''
        ? path.resolve(env.DSH_HOME)
        : path.join(os.homedir(), '.dsh');
}

/**
 * A plugin-owned directory under the DSH home.
 * @param {string} [home] - the DSH home; defaults to {@link dshHome}.
 * @param {string[]} [parts] - path segments below {@link STATE_DIR}.
 * @returns {string} the absolute path.
 */
export function statePath(home = dshHome(), ...parts) {
    return path.join(home, STATE_DIR, ...parts);
}

/**
 * The optional index cache directory under the DSH home.
 *
 * The host creates it with mode `0700` only when the operator enabled index
 * caching; the worker treats the resulting `cache_dir` as a hint and walks when
 * the field is absent.
 * @param {string} [home] - the DSH home; defaults to {@link dshHome}.
 * @returns {string} the absolute cache directory path.
 */
export function indexCachePath(home = dshHome()) { return statePath(home, 'index-cache'); }
