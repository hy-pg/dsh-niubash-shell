/**
 * dsh-niubash-shell — a Niubash-backed shell tool for DeepSeek Harness.
 *
 * This plugin publishes ONE model-facing tool, `niu`, plus the prompt section
 * that explains it, and hides the host's PowerShell tool while it is mounted.
 * Everything else is inherited from the host: the sandbox policy, approvals,
 * job registry, subprocess governance, credential scrubbing and output spilling
 * all run through the host's own services — this plugin supplies only the argv,
 * the working directory, the budgets and the terminal overrides.
 *
 * Why a tool instead of `ctx.shell`: `bash-local` has no executable field (its
 * Config is cwd/timeoutMs/maxTimeoutMs/maxOutputBytes/maxSpillBytes/graceMs only),
 * and on Windows the host disables `bash-sandbox` and `tool-bash` entirely and
 * mounts `pwsh-sandbox` as `ctx.shell`. Taking `ctx.shell` would mean displacing
 * PowerShell for every consumer; publishing a tool leaves the host executor
 * untouched and can be removed without a restart-time conflict.
 *
 * @module dsh-niubash-shell
 */
import path from 'node:path';
import { errorMessage } from './shells/types.js';
import { NIU_TOOL_NAME } from './shells/constants.js';
import { bashToolDefinition } from './shells/tool.js';
import { hostBashDefinition } from './shells/host-tool.js';
import { startSessionBash } from './shells/session-execution.js';
import { sessionWorkdir } from './session-shells.js';
import { resolveNiuShell } from './resolve-niu.js';
import { mountPwshSuppression } from './suppress-pwsh.js';
import { withToolChange } from './publication/changes.js';
import { publicationRegistration } from './publication/reentry.js';
import { resolveSessionDirectory } from './adapter/dsh/working-directory.js';
import { scheduleStateCleanup } from './niubash/state-cleanup.js';

export const name = 'dsh-niubash-shell';
/**
 * Only `tools` is required. The prompt section is contributed through an
 * optional `systemPrompt` injection below: making it mandatory would block the
 * whole plugin — including PowerShell suppression — on a host that composes no
 * prompt service, and a session with two shells is worse than one without a
 * routing paragraph.
 */
export const inject = ['tools'];

/** Section name and order for the prompt text this plugin contributes. */
export const PROMPT_SECTION = 'dsh-niubash-shell:tool-niu';
export const PROMPT_ORDER = 3250;

/**
 * Mount the plugin.
 *
 * The mount is deliberately forgiving: a deployment without the bundled payload
 * must still load, report the reason through the logger, and publish nothing.
 * A throw here would fail plugin activation and take the host's PowerShell tool
 * with it, which is strictly worse than a session without Bash.
 *
 * @param {import('@deepseek-ai/cordis').Context} root - the plugin's own fiber.
 * @param {object} [rawConfig] - the row configuration.
 */
export async function apply(root, rawConfig = {}) {
    const config = normalizeConfig(rawConfig);
    // Uninstall cleanup is mounted before payload resolution on purpose: a
    // deployment whose payload is missing still owns a state directory, and an
    // uninstall must still remove it. The effect itself decides whether this
    // teardown is an uninstall; see lib/niubash/state-cleanup.js.
    root.effect(() => () => {
        try {
            const outcome = scheduleStateCleanup({ name });
            if (outcome === 'deferred')
                root.logger?.info?.('dsh-niubash-shell: bundle removed, scheduling state cleanup');
        }
        catch (error) {
            // A leftover cache directory is never a reason to break teardown.
            root.logger?.warn?.(`dsh-niubash-shell: state cleanup could not be scheduled: ${errorMessage(error)}`);
        }
    }, 'dsh-niubash-shell: uninstall state cleanup');
    const shell = resolveNiuShell({ configured: config.niuPath, env: process.env, platform: process.platform });
    if (!shell.available) {
        root.logger?.warn?.(`dsh-niubash-shell: ${NIU_TOOL_NAME} unavailable: ${shell.detail}`);
    }
    // PowerShell suppression is independent of payload resolution: a missing
    // niu.exe must not leave the session with two shells or with none.
    //
    // The `promised` predicate is what keeps its strict failure posture honest.
    // Suppression now refuses prompt assembly when it cannot verify that `niu`
    // replaces `pwsh`. That refusal must apply only to agents that were meant to
    // have `niu`: a deployment with no payload, `publishNiuTool: false`, or a
    // policy that admits no shell would otherwise fail every assembly — turning a
    // missing shell into an unusable session.
    if (config.hidePwsh)
        mountPwshSuppression(root, { promised: shell.available ? shellAuthority(root, config) : () => false });
    if (!shell.available)
        return;
    if (config.extraGuidance !== '') {
        root.inject(['systemPrompt'], (ctx) => {
            ctx.effect(() => ctx.systemPrompt.section({
                name: PROMPT_SECTION,
                order: PROMPT_ORDER,
                interpolate: false,
                text: () => config.extraGuidance,
            }), 'dsh-niubash-shell: extra guidance section');
        });
    }
    mountShell(root, shell, config);
}

/**
 * Validate and default the row configuration.
 * @param {unknown} raw - the stored config object.
 * @returns {{niuPath?: string, hidePwsh: boolean, publishNiuTool: boolean, extraGuidance: string}} the resolved config.
 */
function normalizeConfig(raw) {
    const record = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {};
    const niuPath = typeof record.niuPath === 'string' && record.niuPath.trim() !== '' ? record.niuPath.trim() : undefined;
    return {
        ...(niuPath === undefined ? {} : { niuPath }),
        hidePwsh: record.hidePwsh !== false,
        publishNiuTool: record.publishNiuTool !== false,
        extraGuidance: typeof record.extraGuidance === 'string' ? record.extraGuidance.trim() : '',
    };
}

/**
 * Whether `niu` is meant to exist for one agent at all.
 *
 * Extracted so PowerShell suppression can tell two situations apart that
 * otherwise look identical from the registry:
 *
 *   · `niu` is missing because the host is still publishing it, the payload is
 *     absent, `publishNiuTool` is off, or the sandbox policy admits no shell —
 *     a session that was never going to have `niu`;
 *   · `niu` is missing although it was promised — a genuine fault.
 *
 * Suppression must not turn the first case into a refusal: a deployment with no
 * payload would then fail every prompt assembly, trading a missing shell for an
 * unusable session. It must refuse in the second, because a mask that hides
 * `pwsh` while the replacement cannot run leaves no shell at all.
 *
 * @param {object} root - the plugin fiber.
 * @param {object} config - the resolved config.
 * @returns {(agent: object) => boolean} the per-agent predicate.
 */
function shellAuthority(root, config) {
    return (agent) => {
        if (!config.publishNiuTool || !agent?.session)
            return false;
        try {
            const policy = root.get('sandboxPolicy')?.resolve({ session: agent.session });
            if (policy === undefined)
                return false;
            if (!['read-only', 'workspace-write', 'danger-full-access'].includes(policy.mode))
                return false;
            return policy.mode === 'danger-full-access' || Boolean(root.get('sandbox')?.confine);
        }
        catch {
            return false;
        }
    };
}

/**
 * Publish the `niu` tool per agent, re-resolving live authority on every call.
 *
 * The tool lands in the agent's own registry layer (not the global one), so a
 * session-scoped denial is a property of that layer and cannot leak between
 * sessions. Publication goes through the host's refusal queue: the harness
 * refuses a registration that re-enters an append, and retrying it blindly is
 * what produced duplicate-layer errors in the original implementation.
 *
 * @param {object} root - the plugin fiber.
 * @param {object} shell - the resolved payload.
 * @param {object} config - the resolved config.
 */
function mountShell(root, shell, config) {
    if (!config.publishNiuTool)
        return;
    const entries = new Map();
    let stopped = false;
    /**
     * The host job registry, read through injection rather than a mount-time
     * `root.get('jobs')` snapshot.
     *
     * The snapshot was wrong in a way that quietly cost a whole capability: core
     * mounts the job registry after plugin fibers start, so the one read returned
     * `undefined`, `hostBashDefinition` therefore omitted the `run_in_background`
     * parameter from the schema, and the tool advertised itself as foreground-only
     * for the rest of the process lifetime. Nothing failed; the parameter simply
     * never existed.
     *
     * `jobs` is also a tracked service: every `ctx.get('jobs')` hands out a fresh
     * traceable proxy, so identity comparison is meaningless and the value must be
     * re-read per use, not captured.
     */
    let jobs;
    let jobsSeen = false;

    const allowed = (agent) => !stopped && shellAuthority(root, config)(agent);

    const clear = (entry) => {
        try {
            withToolChange([entry.agent], () => entry.dispose?.());
        }
        catch (error) {
            root.logger?.warn?.(`dsh-niubash-shell: ${NIU_TOOL_NAME} teardown failed: ${errorMessage(error)}`);
        }
        finally {
            entry.dispose = undefined;
        }
    };

    const publish = (entry, definition) => {
        if (!entry.ctx)
            return;
        try {
            entry.dispose = publicationRegistration(entry.ctx, () => withToolChange([entry.agent], () => entry.ctx.tools.register(definition)));
            entry.definition = definition;
        }
        catch (error) {
            root.logger?.warn?.(`dsh-niubash-shell: ${NIU_TOOL_NAME} publication failed: ${errorMessage(error)}`);
        }
    };

    const reconcile = () => {
        for (const [agent, entry] of entries) {
            if (!entry.ctx)
                continue;
            const publishable = allowed(agent);
            // A settled definition is not automatically a *current* one: the job
            // registry can arrive after the first publication, and its presence
            // changes the schema (`run_in_background`). Compare the fact the
            // definition was built with, not just whether it is registered.
            const stale = entry.definition !== undefined && entry.hasJobs !== (jobs !== undefined);
            if (entry.dispose && entry.published === publishable && !stale)
                continue;
            clear(entry);
            if (!publishable)
                continue;
            const base = bashToolDefinition({ file: shell.file, source: shell.source, subprocess: root.get('subprocess') });
            const definition = hostBashDefinition(root, base, (args, exec, standing, policy, dshEnv, options) => startSessionBash({
                ctx: root,
                bash: shell,
                active: () => entry.dispose !== undefined && entries.has(exec.agent) && allowed(exec.agent),
            }, args, exec, standing, policy, dshEnv, options), async (args, session, exec) => {
                const basis = await resolveSessionDirectory(root, exec.agent, exec.signal);
                return { workdir: sessionWorkdir(args, { header: { cwd: basis.cwd } }), basis };
            }, jobs);
            Object.assign(definition, { name: NIU_TOOL_NAME });
            publish(entry, definition);
            entry.published = entry.dispose !== undefined;
            entry.hasJobs = jobs !== undefined;
        }
    };

    const scheduleReconcile = () => {
        if (stopped)
            return;
        setImmediate(() => { if (!stopped) reconcile(); });
    };

    const attach = (agent) => {
        if (stopped || !agent?.ctx || entries.has(agent))
            return;
        const entry = { agent, ctx: undefined, fiber: undefined, dispose: undefined, definition: undefined, published: false };
        entries.set(agent, entry);
        entry.fiber = agent.ctx.plugin(child => {
            child.inject(['tools'], toolsCtx => {
                entry.ctx = toolsCtx;
                scheduleReconcile();
            });
        });
    };

    const detach = (agent) => {
        const entry = entries.get(agent);
        if (!entry)
            return;
        entries.delete(agent);
        setImmediate(async () => { clear(entry); await entry.fiber?.dispose(); });
    };

    root.effect(() => () => {
        stopped = true;
        for (const agent of [...entries.keys()])
            detach(agent);
    }, 'dsh-niubash-shell: session shell layers');

    root.on('agent/created', ({ agent }) => attach(agent));
    root.on('agent/disposed', ({ agent }) => detach(agent));
    root.on('session/event', (_session, event) => {
        if (event.type === 'sandbox/mode')
            scheduleReconcile();
    });
    root.inject(['sandbox'], () => scheduleReconcile());
    root.inject(['sandboxPolicy', 'subprocess'], () => scheduleReconcile());
    // The job registry arrives after plugin fibers start. Wait for it, publish
    // again when it lands (the schema gains `run_in_background`), and drop back to
    // the foreground-only definition when it is torn down — a settled tool must
    // never advertise a parameter whose service is gone.
    root.inject(['jobs'], (jobsCtx) => {
        jobsSeen = true;
        jobs = jobsCtx.get('jobs');
        scheduleReconcile();
        jobsCtx.effect(() => () => {
            jobs = undefined;
            scheduleReconcile();
        }, 'dsh-niubash-shell: job registry');
    });
    // A host without a job registry never resolves the injection above, which is
    // the correct outcome: the schema simply omits the parameter. `jobsSeen` marks
    // the fact for diagnostics without changing that behavior.
    void jobsSeen;
    for (const agent of root.get('agents')?.list?.() ?? [])
        attach(agent);
}

export default apply;
