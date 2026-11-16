// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../contracts/OutcomeAssertions.sol";

/**
 * Symbolic proofs for OutcomeAssertions, run with Halmos (`halmos --contract OutcomeAssertionsProof`).
 *
 * Every `check_` function is proved for all values of its arguments: Halmos explores every path symbolically and fails
 * with a counterexample if any path that does not revert breaks an `assert`. Forge ignores `check_` functions.
 * Run from the repo root (the contract keys transient storage by a hash, which needs the generic storage model):
 *   FOUNDRY_DYNAMIC_TEST_LINKING=false halmos --contract OutcomeAssertionsProof --storage-layout generic
 *
 * The token is a puppet: the test sets each balance and allowance before `assertPre` and again before `assertPost`, so
 * the proof covers whatever the batch in between did, including any token behaviour (fee-on-transfer, rebasing,
 * malicious). What is proved is the contract's own promise: if `assertPost` does not revert, the outcome matches the spec.
 */

interface Vm {
    function prank(address) external;
    function deal(address, uint256) external;
}

contract PuppetToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function setBalance(address who, uint256 v) external {
        balanceOf[who] = v;
    }

    function setAllowance(address owner, address spender, uint256 v) external {
        allowance[owner][spender] = v;
    }
}

contract OutcomeAssertionsProof {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant USER = address(0x1000);
    address internal constant RECIPIENT = address(0x2000);

    OutcomeAssertions internal oa;
    PuppetToken internal token;

    function setUp() public {
        oa = new OutcomeAssertions();
        token = new PuppetToken();
    }

    function _spec(uint8 kind, address tok, uint256 amount, uint256 gasBudget) internal view returns (OutcomeAssertions.AssertionSpec memory s) {
        s.taskKind = kind;
        s.user = USER;
        s.token = tok;
        s.recipientOrSpender = RECIPIENT;
        s.expectedAmount = amount;
        s.ethGasBudgetWei = gasBudget;
        s.expectedUserCodeHash = USER.codehash;
    }

    function _pre(OutcomeAssertions.AssertionSpec memory s) internal {
        vm.prank(USER);
        oa.assertPre(s);
    }

    function _post(OutcomeAssertions.AssertionSpec memory s) internal {
        vm.prank(USER);
        oa.assertPost(s);
    }

    function _setTokenBalances(uint256 user, uint256 recipient) internal {
        token.setBalance(USER, user);
        token.setBalance(RECIPIENT, recipient);
    }

    /// Token transfer: if assertPost passes, the recipient gained exactly `amount` and the user lost exactly `amount`.
    function check_tokenTransferIsExact(uint256 amount, uint256 preUser, uint256 preRec, uint256 postUser, uint256 postRec) public {
        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), amount, 0);
        _setTokenBalances(preUser, preRec);
        _pre(s);
        _setTokenBalances(postUser, postRec);
        _post(s);

        assert(postRec >= preRec && postRec - preRec == amount);
        assert(preUser >= postUser && preUser - postUser == amount);
    }

    /// Native transfer: if assertPost passes, the recipient gained exactly `amount` and the user lost at most
    /// `amount + ethGasBudgetWei`. This is the on-chain bound: no batch can take more ETH than the user approved.
    function check_nativeTransferIsBounded(uint256 amount, uint256 gasBudget, uint256 preUser, uint256 preRec, uint256 postUser, uint256 postRec) public {
        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(0), amount, gasBudget);
        vm.deal(USER, preUser);
        vm.deal(RECIPIENT, preRec);
        _pre(s);
        vm.deal(USER, postUser);
        vm.deal(RECIPIENT, postRec);
        _post(s);

        assert(postRec >= preRec && postRec - preRec == amount);
        assert(preUser >= postUser);
        uint256 lost = preUser - postUser;
        assert(lost >= amount && lost - amount <= gasBudget);
    }

    /// Approve / revoke: if assertPost passes, the allowance is exactly the bound in the spec.
    function check_approveIsExact(uint256 bound, uint256 postAllowance) public {
        OutcomeAssertions.AssertionSpec memory s = _spec(2, address(token), bound, 0);
        _pre(s);
        token.setAllowance(USER, RECIPIENT, postAllowance);
        _post(s);

        assert(postAllowance == bound);
    }

    /// Fail closed: a spec whose taskKind is neither TRANSFER (1) nor APPROVE (2) never passes.
    function check_unknownTaskKindNeverPasses(uint8 kind, uint256 amount, uint256 preUser, uint256 postUser) public {
        OutcomeAssertions.AssertionSpec memory s = _spec(kind, address(token), amount, 0);
        token.setBalance(USER, preUser);
        _pre(s);
        token.setBalance(USER, postUser);
        _post(s);

        assert(kind == 1 || kind == 2);
    }

    /// Atomic: assertPost with no assertPre earlier in the same transaction always reverts.
    function check_postWithoutPreReverts(uint8 kind, uint256 amount) public {
        OutcomeAssertions.AssertionSpec memory s = _spec(kind, address(token), amount, 0);
        vm.prank(USER);
        try oa.assertPost(s) {
            assert(false);
        } catch {}
    }

    /// No replay: a second assertPost for the same spec in the same transaction always reverts.
    function check_postCannotReplay(uint256 amount, uint256 preUser, uint256 preRec) public {
        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), amount, 0);
        _setTokenBalances(preUser, preRec);
        _pre(s);
        _setTokenBalances(preUser - amount, preRec + amount);
        _post(s);
        vm.prank(USER);
        try oa.assertPost(s) {
            assert(false);
        } catch {}
    }
}
