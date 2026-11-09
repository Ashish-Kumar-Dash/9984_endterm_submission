# @acl/policy

**Owner:** H2

[6] policy engine R1–R16 (TypeScript, pure functions). Rule spec owned by H1: `@acl/interfaces` invariants + the C4 kit in `@acl/harness` (§5.7).

- **Produces:** I4 PolicyVerdict
- **Consumes:** I2, resolved slots

Spec: `architecture_v2.md`. Shared types come from `@acl/interfaces`; never redefine them locally.
