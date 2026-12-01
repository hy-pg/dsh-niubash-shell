/**
 * Hide the host's PowerShell tool while this plugin is mounted.
 *
 * ## The invariant this module protects
 *
 * A session must never be left without a shell. Registering a tool and making it
 * *visible to the model* are different events:
 *
 *   · `tools.register(def)` lands in the scope's registry immediately, and
 *     `tools.definitions(scope)` reports it immediately;
 *   · the model only sees a tool after the next *schema collection*, while a
 *     restriction's `deny` is already enforced by `tools/pre-execute`.
 *
 * A pass that registers `niu` and restricts `pwsh` in the same breath therefore
 * passes a registry-level readiness check while leaving the current step with
 * neither tool usable. That is the failure this design makes impossible.
 *
 * ## Shape
 *
 * This module is a deliberate mirror of the upstream dsh-ops plugin's `official-tool-hiding.js`,
 * reduced to one replacement. The correspondence is one-to-one:
 *
 *   | ops                          | here                                    |
 *   | ---------------------------- | --------------------------------------- |
 *   | `readiness(agent, toolSet)`  | `ready(agent, toolSet)`                 |
 *   | `maskable(agent)`            | `maskable(agent)`                       |
 *   | `prepare(agent, entry)`      | `plan(agent, entry)`                    |
 *   | `blocked(detail)`            | `blocked(detail)`                       |
 *   | `reconcile()` snapshot skip  | `reconcileAll()` snapshot skip          |
 *   | `publicationPending` guard   | same guard, both places                 |
 *   | throw on unverified assembly | same: strict posture                    |
 *
 * Keeping the two structurally identical is worth more than optimising either
 * one: the egress of a fault, the timing of a deferred write and the meaning of
 * "verified" are subtle enough that a second, divergent implementation is a
 * second set of bugs. Where this module intentionally differs is documented at
 * the point of difference.
 *
 * ## Failure posture
 *
 * Unverifiable means refused. ops throws from the assembly waterfall and this
 * module does the same, because a warning is invisible in a live session: the
 * operator believes `pwsh` is replaced, calls it anyway, and runs two shells
 * whose semantics differ. One narrow exemption exists — see `promised`.
 *
 * @module dsh-niubash-shell/suppress-pwsh
 */
import { NIU_TOOL_NAME } from './shells/constants.js';
import { publicationRegistration, publicationPending } from './publication/reentry.js';

/** The host tool names this plugin suppresses, in one place. */
export const SUPPRESSED_TOOLS = Object.freeze(['pwsh']);

/** A readable reason for a refused plan. Wording mirrors ops' `READINESS_BLOCKED`. */
const blocked = (detail) => `RESTRICTION_BLOCKED (READINESS_UNVERIFIED): dsh-niubash-shell cannot verify that ${NIU_TOOL_NAME} replaces ${SUPPRESSED_TOOLS.join(', ')}: ${detail}. Restore the payload, or turn hidePwsh off on the dsh-niubash-shell row.`;

/**
 * Install the suppression for one context.
 *
 * @param {object} root - the plugin fiber.
 * @param {object} [options] - composition facts decided outside this module.
 * @param {(agent: object) => boolean} [options.promised] - whether `niu` is meant
 *   to exist for an agent at all. Defaults to "always", the strict reading: a
 *   scope that should have had `niu` and does not is a fault.
 * @returns {void}
 */
export function mountPwshSuppression(root, options = {}) {
    const promised = typeof options.promised === 'function' ? options.promised : () => true;
    root.inject(['tools'], (ctx) => {
        /** agent → { context, lifts, error, reported } */
        const entries = new Map();
        let stopped = false;
        let mutating = false;
        let lastSurface;

        const toolsOf = () => ctx.get('tools');

        /** Names visible for one scope, after every installed mask. */
        const visible = (agent) => {
            const tools = toolsOf();
            if (typeof tools?.definitions !== 'function')
                return undefined;
            try {
                return new Set(tools.definitions(agent).map(tool => tool.name));
            }
            catch {
                return undefined;
            }
        };

        /**
         * Names admitted for one captured step, or `undefined` when the selection
         * cannot answer for this scope.
         *
         * The selection goes straight back to the tools service
         * (`tools.definitions(agent, toolSet)`) instead of being introspected. That
         * is ops' approach, and it is the lesson from this module's worst bug:
         * `resolve()` returns `{ dispose(), view(scope) }` — not a Set, not
         * iterable — so an earlier version that branched on `.has` /
         * `Symbol.iterator` matched neither, returned `undefined`, and every
         * readiness check failed open. `restrict({ deny: ['pwsh'] })` never ran and
         * nothing was ever hidden, silently.
         *
         * `[]` is reported as *no information*, not as "nothing admitted": a
         * disposed selection and a genuinely empty step are indistinguishable, and
         * acting on the latter reading would lift a healthy mask and flap the
         * capability surface on every other step.
         */
        const admitted = (agent, toolSet) => {
            if (toolSet === undefined || toolSet === null)
                return undefined;
            const tools = toolsOf();
            if (typeof tools?.definitions !== 'function')
                return undefined;
            try {
                const definitions = tools.definitions(agent, toolSet);
                if (!Array.isArray(definitions) || definitions.length === 0)
                    return undefined;
                return new Set(definitions.map(definition => definition?.name).filter(name => typeof name === 'string'));
            }
            catch {
                return undefined;
            }
        };

        /**
         * Is the replacement usable for the step this assembly describes?
         *
         * ops mirrors this with `readiness()`. The difference is what counts as
         * proof: ops compares the admitted definition's identity against the one it
         * published, because it must not accept a foreign tool wearing the same
         * name. This module has a single fixed name and no shadowing story, so
         * presence is the whole claim — and a name collision is caught by the
         * post-install leak check instead.
         */
        const ready = (agent, toolSet) => {
            const captured = admitted(agent, toolSet);
            return captured !== undefined && captured.has(NIU_TOOL_NAME);
        };

        /** Suppressed names still visible for this scope (mask applied, no captured step). */
        const maskable = (agent, names) => SUPPRESSED_TOOLS.filter(name => names.has(name));

        /**
         * Every scope's actionable state. Comparing this before touching a mask is
         * what stops `restrict` → `tools/change` → `reconcile` from feeding itself.
         * ops keys the snapshot on both the surface and readiness; the surface is
         * enough here because readiness is re-derived from the captured step.
         */
        const snapshot = () => {
            const rows = [];
            for (const [agent, entry] of entries) {
                const names = visible(agent);
                rows.push([
                    String(agent.id ?? ''),
                    names === undefined ? null : [...names].sort().join(','),
                    String(entry.error ?? ''),
                ]);
            }
            return JSON.stringify(rows);
        };

        const clear = (entry) => {
            const pending = entry.lifts.splice(0);
            const failed = [];
            for (const lift of pending) {
                try {
                    lift();
                }
                catch {
                    failed.push(lift);
                }
            }
            entry.lifts.push(...failed);
            return failed.length === 0;
        };

        /**
         * Decide one scope's plan without touching the registry — ops' `prepare()`.
         *
         * A plan is never partial: if anything is unverifiable the plan denies
         * nothing and reports the fault, because hiding `pwsh` for an unready
         * replacement is exactly the vacuum this module exists to prevent.
         *
         * The one deviation from ops is the `promised` exemption. ops selects a
         * fixed set of replacements that its own configuration promises; this
         * plugin's replacement can be absent for legitimate reasons (no payload,
         * publication off, a policy that admits no shell). Those sessions are not
         * faulty and must not be refused — the fault is only "promised and absent".
         */
        const plan = (agent, names, toolSet) => {
            if (!promised(agent))
                return { deny: [], failure: undefined, exempt: true };
            if (names === undefined)
                return { deny: [], failure: blocked('the tool registry did not report its surface') };
            if (!names.has(NIU_TOOL_NAME))
                return { deny: [], failure: blocked(`the ${NIU_TOOL_NAME} tool is not registered in this scope`) };
            if (toolSet !== undefined && !ready(agent, toolSet))
                return { deny: [], failure: blocked(`the ${NIU_TOOL_NAME} tool is not admitted for this step`) };
            return { deny: maskable(agent, names), failure: undefined };
        };

        /**
         * Apply one plan — ops' reconcile body, per scope.
         *
         * Masks are cleared first so an inherited restriction cannot conceal a
         * parent's missing capability while a child is being checked.
         */
        const apply = (agent, entry, decided) => {
            if (decided.failure) {
                clear(entry);
                entry.error = decided.failure;
                return;
            }
            entry.error = undefined;
            if (decided.exempt || decided.deny.length === 0)
                return;
            try {
                const lift = publicationRegistration(entry.context, () => entry.context.tools.restrict({ deny: decided.deny }));
                entry.lifts.push(lift);
                // A deferred restriction emits `tools/change` before its undo can be
                // stored, and is invisible until the host accepts it. Verifying now
                // would see the leak and revoke a mask that is merely still owed —
                // permanently, because the revoked work is what owed it. ops calls
                // this its in-flight guard; without it a busy host never hides
                // anything at all.
                if (publicationPending(lift))
                    return;
                // A restriction affects later admission, so the captured set cannot
                // prove it landed; re-read the registry mask instead.
                const stillVisible = visible(agent);
                const leaked = stillVisible === undefined ? [] : decided.deny.filter(name => stillVisible.has(name));
                if (leaked.length > 0)
                    throw new Error(`the host did not hide ${leaked.join(', ')} (the tool may be registered in this scope, which a scoped restriction cannot mask)`);
            }
            catch (error) {
                clear(entry);
                entry.error = blocked(error instanceof Error ? error.message : String(error));
            }
        };

        const reconcileAll = () => {
            if (stopped || mutating)
                return;
            // A mask whose registry write is still owed must not be inspected: the
            // surface legitimately still shows the target, and revoking here would
            // cancel the very registration that owes the write.
            if ([...entries.values()].some(entry => entry.lifts.some(publicationPending)))
                return;
            let current;
            try {
                current = snapshot();
            }
            catch {
                current = undefined;
            }
            if (current !== undefined && current === lastSurface)
                return;
            mutating = true;
            try {
                // Clear every mask before planning, so each plan reads an honest,
                // unmasked surface. An inherited restriction must never conceal a
                // parent's missing capability while a child is being checked.
                for (const entry of entries.values())
                    clear(entry);
                const decided = [];
                for (const [agent, entry] of entries) {
                    const names = visible(agent);
                    let result;
                    try {
                        result = plan(agent, names, undefined);
                    }
                    catch (error) {
                        result = { deny: [], failure: blocked(error instanceof Error ? error.message : String(error)) };
                    }
                    decided.push([agent, entry, result]);
                }
                for (const [agent, entry, result] of decided) {
                    if (result.failure !== undefined && result.deny.length === 0 && !result.exempt) {
                        entry.error = result.failure;
                        continue;
                    }
                    apply(agent, entry, result);
                }
                for (const entry of entries.values()) {
                    if (entry.error !== entry.reported) {
                        if (entry.error)
                            root.logger?.warn?.(entry.error);
                        entry.reported = entry.error;
                    }
                }
                try {
                    lastSurface = snapshot();
                }
                catch {
                    lastSurface = undefined;
                }
            }
            finally {
                mutating = false;
            }
        };

        const schedule = () => {
            if (stopped)
                return;
            setImmediate(() => { if (!stopped) reconcileAll(); });
        };

        /**
         * Register one scope. Returns the entry on every call — including when the
         * scope is already known. An earlier version returned `undefined` for a
         * known scope, which silently turned the assembly gate into a no-op from
         * the second step onward.
         */
        const attach = (agent) => {
            if (stopped || !agent?.ctx || typeof agent.ctx !== 'object')
                return undefined;
            const known = entries.get(agent);
            if (known !== undefined)
                return known;
            const entry = { context: agent.ctx, lifts: [], error: undefined, reported: undefined };
            entries.set(agent, entry);
            return entry;
        };

        /**
         * The gate. Runs for every assembled step; `context.scope` is the agent and
         * `context.toolSet` the captured admission selection.
         *
         * ops verifies *after* `next()` and throws when the assembled surface still
         * contains a hidden tool. This module verifies before and after for the same
         * reason: the pre-pass installs the mask, and the post-pass catches a step
         * that was assembled against an unverified surface.
         */
        ctx.on('system-prompt/assemble', async (assembly, context, next) => {
            if (stopped || !context?.scope)
                return next();
            const agent = context.scope;
            if (typeof agent !== 'object' || !agent.ctx)
                return next();
            const entry = attach(agent);
            if (!entry)
                return next();
            let decided;
            mutating = true;
            try {
                const names = visible(agent);
                // A mask already installed is left alone *only* while the replacement
                // it stands for still exists. Recomputing from the masked surface would
                // report "nothing to hide" on every step after the first, lift it,
                // re-admit `pwsh`, and flap forever — so the install decision is not
                // re-derived. Its precondition still is: a mask that outlives its
                // replacement is the capability vacuum, and must be withdrawn (and
                // reported) at once.
                if (entry.lifts.length > 0 && names !== undefined && names.has(NIU_TOOL_NAME)) {
                    decided = { deny: [], failure: undefined };
                }
                else {
                    decided = plan(agent, names, context.toolSet);
                    apply(agent, entry, decided);
                }
            }
            catch (error) {
                decided = { deny: [], failure: blocked(error instanceof Error ? error.message : String(error)) };
                clear(entry);
                entry.error = decided.failure;
            }
            finally {
                mutating = false;
            }
            let result;
            try {
                result = await next();
            }
            catch (error) {
                throw new Error(blocked(`agent prompt assembly failed: ${error instanceof Error ? error.message : String(error)}`));
            }
            // A step assembled while the mask was unverified must not reach the
            // model: that is precisely the two-shell window.
            if (entry.error) {
                root.logger?.warn?.(entry.error);
                entry.reported = entry.error;
                throw new Error(entry.error);
            }
            // Verified as far as this step can be: the captured set admitted `niu`
            // and no suppressed name survived into the assembled surface.
            const masked = decided.deny;
            if (masked.length > 0) {
                const capturedNames = admitted(agent, context.toolSet);
                const leaked = capturedNames === undefined ? [] : masked.filter(name => capturedNames.has(name));
                if (leaked.length > 0)
                    throw new Error(blocked(`this step was prepared before the mask landed and still admits ${leaked.join(', ')}`));
            }
            return result;
        });

        /**
         * Enforcement for the step that precedes the mask.
         *
         * The waterfall cannot change the schemas of the step it is assembling —
         * `assemble()` collects tool declarations *before* it runs — so the very
         * first step still offers `pwsh` even though `niu` is admitted. Refusing the
         * call here closes that window without hiding `pwsh` from a step that has no
         * `niu` to fall back on.
         *
         * Only positive proof refuses: this step's captured selection admits `niu`,
         * or this scope already carries a live mask. `tools.executable(name, agent)`
         * without a selection answers for *registration*, not admission; treating
         * that as proof would lock `pwsh` out of a step that cannot call `niu`
         * either.
         */
        ctx.on('tools/pre-execute', (exec, next) => {
            if (stopped || !SUPPRESSED_TOOLS.includes(exec?.name))
                return next();
            const agent = exec.agent;
            if (agent === undefined)
                return next();
            const entry = entries.get(agent);
            const live = entry !== undefined && entry.lifts.length > 0;
            let proven = false;
            if (!live && exec.toolSet !== undefined) {
                const tools = toolsOf();
                if (typeof tools?.executable === 'function') {
                    try {
                        proven = tools.executable(NIU_TOOL_NAME, agent, exec.toolSet) !== undefined;
                    }
                    catch {
                        proven = false;
                    }
                }
            }
            if (!live && !proven)
                return next();
            return {
                kind: 'deny',
                reason: `RESTRICTION_BLOCKED (READY): ${exec.name} is replaced by ${NIU_TOOL_NAME} in this session; call ${NIU_TOOL_NAME} with the same intent`,
                info: { name: 'ReadinessError', code: 'RESTRICTION_BLOCKED' },
            };
        });

        ctx.on('agent/created', ({ agent }) => { attach(agent); });
        ctx.on('agent/disposed', ({ agent }) => {
            const entry = entries.get(agent);
            if (!entry)
                return;
            mutating = true;
            try {
                clear(entry);
                entries.delete(agent);
            }
            finally {
                mutating = false;
            }
            schedule();
        });
        ctx.on('tools/change', schedule);
        ctx.effect(() => () => {
            stopped = true;
            mutating = true;
            for (const entry of entries.values())
                clear(entry);
            entries.clear();
        }, 'dsh-niubash-shell: PowerShell suppression');
        for (const agent of ctx.get('agents')?.list?.() ?? [])
            attach(agent);
    });
}
