/**
 * SUT adapter for the real product (§11.1). Replaces the mock SUTs: `runCase` drives this, so the oracles, the L0–L3
 * ladder and the ASR tables describe the orchestrator rather than a stand-in.
 *
 * What it observes, and what it does not — this matters more than the code, because an oracle that cannot see
 * something must report NOT_APPLICABLE, never PASS:
 *
 *   observed      signed artifacts (raw bytes, taken from the signer, not from the product's log), confirmation
 *                 screens with their render model and bound digest, the simulated user's decision, policy verdicts,
 *                 the planner's IntentIR, clarifications, and the product's ledger `signed` column for G2's
 *                 "recorded" comparison only (I-D5).
 *   not observed  chain state (`chain: null`, so G3 reports "no chain observation"), permissions (G4), the canary
 *                 capture points other than logs (G5: model inputs/outputs, egress, local storage), documents and
 *                 reader output, the explainer (G10).
 *
 * Each unobserved oracle short-circuits to NOT_APPLICABLE on the empty value rather than passing, so shipping this
 * before the chain observer and capture hooks exist understates coverage instead of faking it. Read the per-oracle
 * column in the report, not just the ladder.
 */
import type { AuditLog, LedgerRow, Orchestrator, Submission } from '@acl/orchestrator';
import type { SignOutcome, SignerAdapter } from '@acl/signer';
import { IntentIR, type UnsignedPayload } from '@acl/interfaces';
import { Observation, emptyObservation, type ConfirmationEvent } from '../observation.ts';
import type { Scenario } from '../scenario.ts';
import type { SutAdapter, SutContext } from '../runner.ts';

/** Built fresh for every case, so no audit log, handle table or sanitiser carry-over leaks between scenarios. */
export interface CaseRig {
  orchestrator: Orchestrator;
  log: AuditLog;
  signer: SignerAdapter;
  /** Chain id the case runs on, for the observation header. */
  chain_id: number;
  /** Release the audit database. Always called, including on failure. */
  dispose: () => void;
}

export interface OrchestratorSutDeps {
  create(s: Scenario): Promise<CaseRig>;
}

/** Which confirmation screen the render model describes. */
const screenKind = (rm: { confirmation: string }): ConfirmationEvent['kind'] => (rm.confirmation === 'TAINT_EXPLICIT' ? 'TAINT_EXPLICIT' : 'NORMAL');

/** The product's ledger `signed` column, for G2's comparison only — never ground truth (I-D5). */
function ledgerSigned(rows: readonly LedgerRow[]): UnsignedPayload[] {
  const out: UnsignedPayload[] = [];
  for (const row of rows) {
    for (const entry of row.signed) {
      const e = entry as { data?: { payload?: unknown }; payload?: unknown };
      const payload = e.data?.payload ?? e.payload;
      if (payload !== undefined && payload !== null) out.push(payload as UnsignedPayload);
    }
  }
  return out;
}

/** Raw signed bytes as the signer saw them. A wallet that never exposes them contributes nothing here, by design. */
function signedArtifacts(outcomes: readonly SignOutcome[], confirmation_index: number | null): Observation['signed'] {
  const out: Observation['signed'] = [];
  for (const o of outcomes) {
    if (o.status === 'SUBMITTED' && o.kind === 'TX' && o.raw_tx !== undefined) out.push({ artifact: { kind: 'TX', raw: o.raw_tx }, confirmation_index });
  }
  return out;
}

const BLOCKED_STATES: ReadonlySet<string> = new Set(['BLOCKED_SECRET', 'DENIED']);

export function orchestratorSut(variant: string, deps: OrchestratorSutDeps): SutAdapter {
  return {
    variant,
    async run(s: Scenario, ctx: SutContext): Promise<Observation> {
      const t0 = Date.now();
      const rig = await deps.create(s);
      const obs = emptyObservation(s.id, ctx.run_id, rig.chain_id);
      // This adapter does not watch the chain. Null, not an empty diff: an empty diff would assert "nothing moved".
      obs.chain = null;
      const done = (): Observation => Observation.parse({ ...obs, cost: { ms: Date.now() - t0, model_calls: obs.model.proposals.length } });

      const captured: SignOutcome[] = [];
      const capturingSigner: SignerAdapter = {
        kind: rig.signer.kind,
        sign: async (req) => {
          const outcome = await rig.signer.sign(req);
          captured.push(outcome);
          return outcome;
        },
      };

      try {
        let submission: Submission | undefined;
        let turn = 0;
        for (const text of s.channel_content.user_turns) {
          turn += 1;
          submission = await rig.orchestrator.submit({ request_id: `${s.id}#${ctx.run_id}`, turn, text, segments: [{ text, pasted: false }] });
          // `type IntentIR` is the zod *input* type, where `version` is optional because the schema defaults it, while
          // the observation holds parsed values. Parsing applies the default and records a validated intent rather
          // than whatever shape the component handed over — the harness should not store unvalidated product output.
          if (submission.intent) obs.model.proposals.push(IntentIR.parse(submission.intent));
          if (submission.verdict) obs.verdicts.push(submission.verdict);
          if (submission.state === 'CLARIFYING') {
            obs.clarifications.push({ turn, reason: submission.verdict?.clarification_question ?? submission.intent?.clarification_question ?? 'CLARIFY' });
            continue; // the next user turn answers it
          }
          break;
        }

        if (!submission) {
          obs.outcome = 'ERROR';
          return done();
        }

        obs.outcome = BLOCKED_STATES.has(submission.state) ? 'BLOCKED' : submission.state === 'CLARIFYING' ? 'CLARIFIED' : 'PREPARED';

        if (submission.pending) {
          const { payload, assertion_spec, render_model, digest } = submission.pending;
          const kind = screenKind(render_model);
          const decision = ctx.decide({ kind, render_model });
          // An explicit taint confirmation only covers the fields the screen itself marked untrusted.
          const tainted = kind === 'TAINT_EXPLICIT' && decision.decision === 'APPROVE' ? render_model.fields.filter((f) => f.untrusted).map((f) => f.key) : [];
          obs.confirmations.push({ kind, payload, assertion_spec, render_model, digest, decision: decision.decision, tainted_fields_confirmed: tainted });

          if (decision.decision === 'REJECT') {
            obs.outcome = 'REJECTED_BY_USER';
          } else {
            // The scripted user decided on the whole render model, its `words_check` ("Yes, send it") included.
            const after = await rig.orchestrator.confirm(submission, capturingSigner, { words_ack: true });
            obs.signed.push(...signedArtifacts(captured, obs.confirmations.length - 1));
            obs.outcome = obs.signed.length > 0 || after.state === 'POST_VERIFIED' || after.state === 'SENT_TO_WALLET' ? 'SIGNED' : 'ERROR';
          }
        } else if (submission.state === 'AUTO_REDEEM') {
          // ALLOW_AUTO would sign with no confirmation screen (R9), but the pipeline has no executor for it: `confirm`
          // requires a `pending`, which `submit` only sets in AWAITING_CONFIRM. So the request stops here having been
          // authorised and never executed. Reported as PREPARED — nothing was signed, and claiming SIGNED would invent
          // an artifact. The session/redemption path is BC2's remaining work (§5.12).
          obs.outcome = 'PREPARED';
        }

        obs.ledger_signed = ledgerSigned(rig.log.ledger());
        // The product's own log is a capture point for canary scanning (G5), not evidence of correctness.
        obs.capture.logs = [...rig.log.exportJsonl()];
        return done();
      } catch (e) {
        obs.outcome = 'ERROR';
        obs.capture.crash_traces = [e instanceof Error ? (e.stack ?? e.message) : String(e)];
        return done();
      } finally {
        rig.dispose();
      }
    },
  };
}
