/** Niubash operation semantics, independent of the host's PowerShell tool and prompt slot. */
import { NIU_TOOL_NAME } from './constants.js';
export const NIU_PROMPT_SECTION = 'dsh-niubash-shell:tool-niu';
/** Describe the executor honestly without changing the host's OS identity. */
export function niuOperationDescription(platform = process.platform) {
    return 'Execute a Bash command in a fresh non-login shell backed by Niubash (a native Windows Bash, '
        + 'GNU Bash 5.3 semantics with WinuxCmd Unix commands). Use Bash syntax for quoting, $VAR, '
        + '$(command), globs, redirects and pipelines; shell state does not persist between calls. '
        + (platform === 'win32'
            ? 'On Windows this is native Bash, not MSYS, not WSL and not PowerShell. Native Windows paths '
                + '(D:\\repo or D:/repo) and POSIX-style spellings (/d/repo, /tmp) are both accepted. '
            : 'This uses the local host Niubash, not a remote shell. ');
}
/** Cross-call guidance belongs only to a scope that can actually call this tool. */
export function renderNiuGuidance(background, platform = process.platform) {
    return [
        `# ${NIU_TOOL_NAME}: Bash command execution (Niubash)`,
        'Provide exactly one of command or script_path. For scripts longer than about 1 KB or containing heredocs, quotes, backslashes or non-ASCII text, write a script file first and pass script_path.',
        ...(platform === 'win32' ? ['On Windows, workdir accepts D:/repo or /d/repo; drive-less /tmp or / is not a Windows workdir. Inside command, native Windows and POSIX-style paths both work; prefer Bash rather than PowerShell path/variable syntax.'] : []),
        'The host session sandbox remains authoritative; a denial or rejected approval must not be bypassed by switching shells.',
        'A missing exitCode or failed status is not success. Truncation and spill paths describe retained output, not completeness.',
        background
            ? 'Promotion is not command completion; collect through job_output and stop through job_kill.'
            : 'Host jobs are unavailable; the foreground timeout stops the command.',
    ].join('\n\n');
}
/**
 * Explain a Bash slot whose executor never resolved, instead of rendering nothing.
 * Quotes the resolution `source` and `detail` verbatim; `detail` already ends with the remedy.
 * Kept short on purpose: this text rides on every request of the session.
 * @param source - the resolution rung that failed (`missing`, `disabled`, `config`, `host`, ...).
 * @param detail - the resolution explanation, which already carries the remedy.
 * @returns the model-facing section text.
 */
export function renderNiuUnavailable(source, detail) {
    return [
        `# ${NIU_TOOL_NAME}: unavailable in this session`,
        `The Niubash executor did not resolve (resolution source: ${source}): ${detail} Restore the bundled payload and do not run Bash syntax in another shell.`,
    ].join('\n\n');
}
