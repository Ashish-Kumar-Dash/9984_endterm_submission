/**
 * What `@acl/signer/anvil-test` resolves to outside test builds. It holds no accounts and cannot sign (§5.12, I-E5).
 */
import { SignerError, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from './adapter.ts';

export class AnvilTestSigner implements SignerAdapter {
  readonly kind = 'AnvilTestSigner';

  constructor(_rpc: Eip1193) {
    throw new SignerError('NOT_A_TEST_BUILD');
  }

  sign(_request: SignRequest): Promise<SignOutcome> {
    throw new SignerError('NOT_A_TEST_BUILD');
  }
}
