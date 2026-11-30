/**
 * The workdir one session shell call runs in.
 *
 * Trimmed from the original: the installation ladder, mountSessionBash and the
 * refusal helpers belonged to a plugin that owned several shells and a file-tool
 * suite. This package publishes one tool through `hostBashDefinition`, so only
 * the path anchoring survives — and it must survive verbatim, because the
 * placeholder handling below encodes real defects (#180, #204 P3, #318).
 *
 * @module dsh-niubash-shell/session-shells
 */
import path from 'node:path';
import { BashArgumentError } from './shells/argument-error.js';

/**
 * Whether a session workspace is written in a Windows form.
 *
 * The flavour comes from the workspace itself, not from `process.platform`: a
 * Windows session must be resolved with Windows rules even when this helper runs
 * on another host, and a POSIX workspace must never borrow a drive's ambient
 * current directory. A drive-absolute (`C:\ws`) or UNC (`\\server\share`) root
 * is unambiguous; everything else is POSIX.
 * @param {unknown} cwd - the session workspace.
 * @returns {boolean} whether Windows path rules apply.
 */
function windowsFlavoured(cwd) {
    return typeof cwd === 'string' && (/^[A-Za-z]:[\\/]/.test(cwd) || (cwd[0] === '\\' && cwd[1] === '\\'));
}

/**
 * The workdir one session shell call runs in.
 *
 * Adapter placeholders for an unset optional string are "" or whitespace, not a
 * directory to run in: they fall back to the session directory like an omitted
 * value instead of failing the spawn (the executor rejects paths that do not
 * exist).
 *
 * A relative workdir is anchored at the supplied session cwd, never at the helper
 * process's own cwd: that process belongs to the plugin host, and a caller's `.`
 * means the calling session's workspace.
 *
 * A POSIX-style absolute workdir on a Windows session follows bash's own
 * spelling, which writes `/d/…` for `D:\…`: the drive-letter form is mapped onto
 * the Windows form and then anchored and validated like any other absolute path,
 * while a drive-less POSIX absolute (`/`, `/tmp/x`) is refused outright —
 * Windows would read it against the helper process's current drive, the exact
 * ambient base the anchoring here exists to remove.
 *
 * @param {object} args - the tool call arguments.
 * @param {object} session - the authoritative DSH session.
 * @returns {string|undefined} the absolute workdir, or the session directory.
 * @throws {BashArgumentError} when a relative path has no absolute session workspace to anchor at,
 *   names a drive other than the session's, or is a drive-less POSIX absolute path on Windows.
 */
export function sessionWorkdir(args, session) {
    const raw = args?.workdir;
    const explicit = typeof raw === 'string' && raw.trim() === '' ? undefined : raw;
    const cwd = session?.header?.cwd;
    if (explicit === undefined || explicit === null)
        return cwd;
    if (typeof explicit !== 'string')
        return explicit;
    const win = windowsFlavoured(cwd);
    const p = win ? path.win32 : path.posix;
    let candidate = explicit;
    if (win && candidate.startsWith('/') && !candidate.startsWith('//')) {
        const driveForm = /^\/([A-Za-z])(?:\/(.*))?$/.exec(candidate);
        if (driveForm === null) {
            throw new BashArgumentError('invalid workdir: '
                + `${JSON.stringify(candidate)} starts with "/" but carries no usable drive letter; `
                + 'Windows would read it against the host process\'s current drive. '
                + 'Write it as "D:/path" or "/d/path", or cd to it inside the command.', 'workdir');
        }
        candidate = `${driveForm[1].toUpperCase()}:\\${(driveForm[2] ?? '').replaceAll('/', '\\')}`;
    }
    const driveRooted = win && path.win32.parse(candidate).root === '\\';
    if (p.isAbsolute(candidate) && !driveRooted)
        return candidate;
    if (typeof cwd !== 'string' || !p.isAbsolute(cwd) || (win && path.win32.parse(cwd).root === '\\')) {
        throw new BashArgumentError('invalid workdir: resolving the relative path '
            + `${JSON.stringify(candidate)} needs an absolute session workspace, but the session reported `
            + `${JSON.stringify(cwd ?? null)}; pass an absolute workdir instead.`, 'workdir');
    }
    const drive = win ? /^([A-Za-z]):/.exec(candidate) : null;
    if (drive !== null) {
        const sessionDrive = /^([A-Za-z]):/.exec(cwd);
        if (sessionDrive === null || sessionDrive[1].toLowerCase() !== drive[1].toLowerCase()) {
            throw new BashArgumentError('invalid workdir: the drive-relative path '
                + `${JSON.stringify(candidate)} names drive ${drive[1].toUpperCase()}:, but the session workspace is on `
                + `${sessionDrive === null ? 'no drive' : `${sessionDrive[1].toUpperCase()}:`}; `
                + 'write it as an absolute path instead of relying on another drive\'s current directory.', 'workdir');
        }
        return p.resolve(cwd, candidate.slice(2));
    }
    return p.resolve(cwd, candidate);
}
