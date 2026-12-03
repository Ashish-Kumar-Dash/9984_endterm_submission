// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../contracts/OutcomeAssertions.sol";
import {FeeOnTransferToken} from "../contracts/test/FeeOnTransferToken.sol";
import {MockERC20} from "./MockERC20.sol";

interface FuzzVm {
    function prank(address) external;
    function deal(address, uint256) external;
    function etch(address, bytes calldata) external;
    function assume(bool) external pure;
    function expectRevert() external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
}

struct Call {
    address to;
    bytes data;
}

/**
 * Smart-account stand-in: runs a list of calls as ONE transaction and bubbles up the first revert verbatim.
 * Foundry clears transient storage between top-level calls from a test, so pre/post must run inside one call
 * (same reason the existing tests use AtomicBatchUser).
 */
contract Batcher {
    function exec(Call[] calldata calls) external {
        for (uint256 i = 0; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = calls[i].to.call(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }
}

/// Fuzz tests for OutcomeAssertions. The user is a Batcher so its code (and codehash) is stable.
contract OutcomeAssertionsFuzzTest {
    FuzzVm constant vm = FuzzVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    OutcomeAssertions assertions;
    MockERC20 token;
    MockERC20 tokenB;
    address user;
    bytes32 userHash;

    address constant REC = address(0x2222222222222222222222222222222222222222);
    address constant SPENDER = address(0x3333333333333333333333333333333333333333);
    address constant SINK = address(0x4444444444444444444444444444444444444444);

    uint256 constant MAX = type(uint128).max;

    function setUp() public {
        assertions = new OutcomeAssertions();
        token = new MockERC20("A", "A");
        tokenB = new MockERC20("B", "B");
        user = address(new Batcher());
        userHash = user.codehash;
    }

    // ---------------------------------------------------------------- helpers

    function _bound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return lo + (x % (hi - lo + 1));
    }

    function _spec(uint8 kind, address tok, address rec, uint256 amount, uint256 gasBudget)
        internal
        view
        returns (OutcomeAssertions.AssertionSpec memory s)
    {
        s.taskKind = kind;
        s.user = user;
        s.token = tok;
        s.recipientOrSpender = rec;
        s.expectedAmount = amount;
        s.ethGasBudgetWei = gasBudget;
        s.expectedUserCodeHash = userHash;
        s.watchedAllowances = new OutcomeAssertions.AllowancePair[](0);
    }

    function _pre(OutcomeAssertions.AssertionSpec memory s) internal view returns (Call memory) {
        return Call(address(assertions), abi.encodeCall(OutcomeAssertions.assertPre, (s)));
    }

    function _post(OutcomeAssertions.AssertionSpec memory s) internal view returns (Call memory) {
        return Call(address(assertions), abi.encodeCall(OutcomeAssertions.assertPost, (s)));
    }

    function _send(address tok, address to, uint256 amt) internal pure returns (Call memory) {
        return Call(tok, abi.encodeCall(MockERC20.transfer, (to, amt)));
    }

    function _mint(address tok, address to, uint256 amt) internal pure returns (Call memory) {
        return Call(tok, abi.encodeCall(MockERC20.mint, (to, amt)));
    }

    function _approve(address tok, address spender, uint256 amt) internal pure returns (Call memory) {
        return Call(tok, abi.encodeCall(MockERC20.approve, (spender, amt)));
    }

    function _deal(address who, uint256 amt) internal pure returns (Call memory) {
        return Call(address(uint160(uint256(keccak256("hevm cheat code")))), abi.encodeCall(FuzzVm.deal, (who, amt)));
    }

    function _etch(address who, bytes memory code) internal pure returns (Call memory) {
        return Call(address(uint160(uint256(keccak256("hevm cheat code")))), abi.encodeCall(FuzzVm.etch, (who, code)));
    }

    function _arr(Call memory a, Call memory b) internal pure returns (Call[] memory r) {
        r = new Call[](2);
        r[0] = a;
        r[1] = b;
    }

    function _arr(Call memory a, Call memory b, Call memory c) internal pure returns (Call[] memory r) {
        r = new Call[](3);
        r[0] = a;
        r[1] = b;
        r[2] = c;
    }

    function _arr(Call memory a, Call memory b, Call memory c, Call memory d) internal pure returns (Call[] memory r) {
        r = new Call[](4);
        r[0] = a;
        r[1] = b;
        r[2] = c;
        r[3] = d;
    }

    function _run(Call[] memory calls) internal {
        Batcher(user).exec(calls);
    }

    // ------------------------------------------------- 1. ERC-20 transfer delta

    /// Recipient delta == expected passes; any other delta reverts RecipientDeltaMismatch(expected, actual).
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_erc20_recipientDelta(uint256 userBal, uint256 recPre, uint256 expected, uint256 sent, bool exact)
        public
    {
        userBal = _bound(userBal, 0, MAX);
        recPre = _bound(recPre, 0, MAX);
        sent = _bound(sent, 0, userBal);
        expected = exact ? sent : _bound(expected, 0, MAX);
        token.mint(user, userBal);
        token.mint(REC, recPre);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, expected, 0);
        Call[] memory calls = _arr(_pre(s), _send(address(token), REC, sent), _post(s));
        if (sent != expected) {
            vm.expectRevert(abi.encodeWithSelector(OutcomeAssertions.RecipientDeltaMismatch.selector, expected, sent));
        }
        _run(calls);
        if (sent == expected) require(token.balanceOf(REC) == recPre + sent, "balance");
    }

    /// User sends `expected` to the recipient but also leaks `leak` elsewhere: decrease > max -> UserDeltaMismatch.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_erc20_userLeaksExtra(uint256 expected, uint256 leak) public {
        expected = _bound(expected, 0, MAX);
        leak = _bound(leak, 1, MAX);
        token.mint(user, expected + leak);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, expected, 0);
        Call[] memory calls = _arr(_pre(s), _send(address(token), REC, expected), _send(address(token), SINK, leak), _post(s));
        vm.expectRevert(
            abi.encodeWithSelector(OutcomeAssertions.UserDeltaMismatch.selector, expected, expected, expected + leak)
        );
        _run(calls);
    }

    /// Recipient gets `expected` (minted, not from the user) while the user pays less: decrease < expected.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_erc20_userPaysLess(uint256 expected, uint256 paid) public {
        expected = _bound(expected, 1, MAX);
        paid = _bound(paid, 0, expected - 1);
        token.mint(user, MAX);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, expected, 0);
        Call[] memory calls = _arr(_pre(s), _mint(address(token), REC, expected), _send(address(token), SINK, paid), _post(s));
        vm.expectRevert(abi.encodeWithSelector(OutcomeAssertions.UserDeltaMismatch.selector, expected, expected, paid));
        _run(calls);
    }

    /// User balance goes up during the batch: UserDeltaMismatch(expected, expected, 0).
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_erc20_userBalanceIncreases(uint256 expected, uint256 gain) public {
        expected = _bound(expected, 0, MAX);
        gain = _bound(gain, 1, MAX);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, expected, 0);
        Call[] memory calls = _arr(_pre(s), _mint(address(token), REC, expected), _mint(address(token), user, gain), _post(s));
        vm.expectRevert(abi.encodeWithSelector(OutcomeAssertions.UserDeltaMismatch.selector, expected, expected, 0));
        _run(calls);
    }

    /// OBSERVATION (OutcomeAssertions.sol:146-147): if the recipient balance DECREASES, the revert argument
    /// `postRecBal - preRecBal` underflows, so the batch still reverts (fail closed) but with Panic(0x11),
    /// not RecipientDeltaMismatch.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_erc20_recipientBalanceDecrease_panics(uint256 recPre, uint256 drop, uint256 expected) public {
        recPre = _bound(recPre, 1, MAX);
        drop = _bound(drop, 1, recPre);
        expected = _bound(expected, 0, MAX);
        token.mint(REC, recPre);
        vm.prank(REC);
        token.approve(user, type(uint256).max);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, expected, 0);
        Call[] memory calls = _arr(
            _pre(s),
            Call(address(token), abi.encodeCall(MockERC20.transferFrom, (REC, SINK, drop))),
            _post(s)
        );
        vm.expectRevert(abi.encodeWithSignature("Panic(uint256)", 0x11));
        _run(calls);
    }

    /// The 10% fee token delivers amount - amount/10: passes only when the fee rounds to zero (amount < 10).
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_feeOnTransfer_caught(uint256 amount) public {
        amount = _bound(amount, 0, MAX);
        FeeOnTransferToken fee = new FeeOnTransferToken();
        fee.mint(user, amount);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(fee), REC, amount, 0);
        Call[] memory calls = _arr(_pre(s), Call(address(fee), abi.encodeCall(fee.transfer, (REC, amount))), _post(s));
        uint256 delivered = amount - (amount * 10) / 100;
        if (delivered != amount) {
            vm.expectRevert(
                abi.encodeWithSelector(OutcomeAssertions.RecipientDeltaMismatch.selector, amount, delivered)
            );
        }
        _run(calls);
    }

    // ------------------------------------------------------ native ETH budget

    /// ETH: user decrease must lie in [expected, expected + gasBudget]; recipient delta is exact.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_eth_gasBudgetWindow(uint256 userPre, uint256 recPre, uint256 expected, uint256 gasBudget, uint256 extra)
        public
    {
        expected = _bound(expected, 0, 2 ** 90);
        gasBudget = _bound(gasBudget, 0, 2 ** 90);
        extra = _bound(extra, 0, 2 ** 91); // extra user loss on top of `expected` (gas, fees, leaks)
        userPre = _bound(userPre, expected + extra, 2 ** 100);
        recPre = _bound(recPre, 0, 2 ** 100);
        vm.deal(user, userPre);
        vm.deal(REC, recPre);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(0), REC, expected, gasBudget);
        Call[] memory calls = _arr(_pre(s), _deal(REC, recPre + expected), _deal(user, userPre - expected - extra), _post(s));
        if (extra > gasBudget) {
            vm.expectRevert(
                abi.encodeWithSelector(
                    OutcomeAssertions.UserDeltaMismatch.selector, expected, expected + gasBudget, expected + extra
                )
            );
        }
        _run(calls);
    }

    /// ETH: recipient receiving anything other than `expected` reverts RecipientDeltaMismatch.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_eth_recipientDelta(uint256 expected, uint256 received) public {
        expected = _bound(expected, 0, 2 ** 90);
        received = _bound(received, 0, 2 ** 90);
        vm.assume(received != expected);
        vm.deal(user, 2 ** 100);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(0), REC, expected, type(uint64).max);
        Call[] memory calls = _arr(_pre(s), _deal(REC, received), _deal(user, 2 ** 100 - expected), _post(s));
        vm.expectRevert(abi.encodeWithSelector(OutcomeAssertions.RecipientDeltaMismatch.selector, expected, received));
        _run(calls);
    }

    // ------------------------------------------------- 2. allowance postconditions

    /// T2: allowance(user, spender) must equal expectedAmount exactly.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_approve_exactBound(uint256 expected, uint256 actual, bool exact) public {
        actual = exact ? expected : actual;
        OutcomeAssertions.AssertionSpec memory s = _spec(2, address(token), SPENDER, expected, 0);
        Call[] memory calls = _arr(_pre(s), _approve(address(token), SPENDER, actual), _post(s));
        if (actual != expected) {
            vm.expectRevert(
                abi.encodeWithSelector(
                    OutcomeAssertions.AllowancePostconditionFailed.selector, address(token), SPENDER, expected, actual
                )
            );
        }
        _run(calls);
    }

    /// T1: a watched allowance must be unchanged across the batch (error args are pre, post).
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_transfer_watchedAllowanceUnchanged(uint256 before_, uint256 after_, bool same) public {
        after_ = same ? before_ : after_;
        token.mint(user, 1);
        vm.prank(user);
        tokenB.approve(SPENDER, before_);

        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, 1, 0);
        s.watchedAllowances = new OutcomeAssertions.AllowancePair[](1);
        s.watchedAllowances[0] = OutcomeAssertions.AllowancePair(address(tokenB), SPENDER);

        Call[] memory calls = _arr(_pre(s), _send(address(token), REC, 1), _approve(address(tokenB), SPENDER, after_), _post(s));
        if (after_ != before_) {
            vm.expectRevert(
                abi.encodeWithSelector(
                    OutcomeAssertions.AllowancePostconditionFailed.selector, address(tokenB), SPENDER, before_, after_
                )
            );
        }
        _run(calls);
    }

    // ------------------------------------------------ hook pair == assertPre/Post

    /// beforeHook/afterHook (keyed on delegator, any redeemer) enforce the same delta rule.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_hooks_recipientDelta(address redeemer, uint256 expected, uint256 sent, bool exact) public {
        sent = _bound(sent, 0, MAX);
        expected = exact ? sent : _bound(expected, 0, MAX);
        token.mint(user, sent);
        bytes memory terms = abi.encode(_spec(1, address(token), REC, expected, 0));
        bytes memory empty = "";

        Call[] memory calls = _arr(
            Call(address(assertions), abi.encodeCall(assertions.beforeHook, (terms, empty, bytes32(0), empty, bytes32(0), user, redeemer))),
            _send(address(token), REC, sent),
            Call(address(assertions), abi.encodeCall(assertions.afterHook, (terms, empty, bytes32(0), empty, bytes32(0), user, redeemer)))
        );
        if (sent != expected) {
            vm.expectRevert(abi.encodeWithSelector(OutcomeAssertions.RecipientDeltaMismatch.selector, expected, sent));
        }
        _run(calls);
    }

    // ------------------------------------------------------ 3. pre-state misuse

    /// assertPost with no assertPre -> MissingPreStateNonAtomicExecution, for every amount, recipient and kind.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_post_withoutPre_reverts(uint8 kind, uint256 amount, address rec) public {
        kind = uint8(_bound(kind, 1, 2));
        OutcomeAssertions.AssertionSpec memory s = _spec(kind, address(token), rec, amount, 0);
        Call[] memory calls = new Call[](1);
        calls[0] = _post(s);
        vm.expectRevert(OutcomeAssertions.MissingPreStateNonAtomicExecution.selector);
        _run(calls);
    }

    /// Recording the same (caller, spec) twice in one tx -> PreStateAlreadyRecorded.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_pre_twice_reverts(uint8 kind, uint256 amount, address rec) public {
        kind = uint8(_bound(kind, 1, 2));
        vm.assume(rec != user);
        OutcomeAssertions.AssertionSpec memory s = _spec(kind, address(token), rec, amount, 0);
        Call[] memory calls = _arr(_pre(s), _pre(s));
        vm.expectRevert(OutcomeAssertions.PreStateAlreadyRecorded.selector);
        _run(calls);
    }

    /// Real clearing rule (OutcomeAssertions.sol:124-125): post stores flag 2, it does NOT clear to 0. Within
    /// the same tx a consumed key cannot be re-recorded (assertPre -> PreStateAlreadyRecorded) nor re-checked
    /// (assertPost -> MissingPreState...). Only end of transaction resets it.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_afterPost_keyIsConsumed(uint256 amount) public {
        amount = _bound(amount, 0, MAX);
        token.mint(user, amount);
        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, amount, 0);

        Call[] memory again = _arr(_pre(s), _send(address(token), REC, amount), _post(s), _pre(s));
        vm.expectRevert(OutcomeAssertions.PreStateAlreadyRecorded.selector);
        _run(again);

        Call[] memory replay = _arr(_pre(s), _send(address(token), REC, amount), _post(s), _post(s));
        vm.expectRevert(OutcomeAssertions.MissingPreStateNonAtomicExecution.selector);
        _run(replay);

        // A fresh transaction starts clean: the same spec records and passes again.
        _run(_arr(_pre(s), _send(address(token), REC, amount), _post(s)));
    }

    /// Only spec.user may call assertPre/assertPost.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_callerNotUser_reverts(address caller, uint256 amount) public {
        vm.assume(caller != user);
        OutcomeAssertions.AssertionSpec memory s = _spec(1, address(token), REC, amount, 0);

        vm.expectRevert(OutcomeAssertions.CallerNotUser.selector);
        vm.prank(caller);
        assertions.assertPre(s);

        vm.expectRevert(OutcomeAssertions.CallerNotUser.selector);
        vm.prank(caller);
        assertions.assertPost(s);
    }

    /// Hooks: delegator must equal spec.user.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_hooks_delegatorNotUser_reverts(address delegator, uint256 amount) public {
        vm.assume(delegator != user);
        bytes memory terms = abi.encode(_spec(1, address(token), REC, amount, 0));
        bytes memory empty = "";

        vm.expectRevert(OutcomeAssertions.CallerNotUser.selector);
        assertions.beforeHook(terms, empty, bytes32(0), empty, bytes32(0), delegator, address(this));
        vm.expectRevert(OutcomeAssertions.CallerNotUser.selector);
        assertions.afterHook(terms, empty, bytes32(0), empty, bytes32(0), delegator, address(this));
    }

    /// kind 1 with recipient == user -> SelfTransferNotPermitted (assertPre and beforeHook).
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_selfTransfer_reverts(address tok, uint256 amount) public {
        OutcomeAssertions.AssertionSpec memory s = _spec(1, tok, user, amount, 0);
        Call[] memory calls = new Call[](1);
        calls[0] = _pre(s);
        vm.expectRevert(OutcomeAssertions.SelfTransferNotPermitted.selector);
        _run(calls);

        bytes memory empty = "";
        calls[0] = Call(
            address(assertions),
            abi.encodeCall(assertions.beforeHook, (abi.encode(s), empty, bytes32(0), empty, bytes32(0), user, address(this)))
        );
        vm.expectRevert(OutcomeAssertions.SelfTransferNotPermitted.selector);
        _run(calls);
    }

    /// Code hash changed between pre and post -> CodeHashMutated(expected, actual), checked before any balance.
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_codeHashMutated_reverts(uint8 kind, bytes memory newCode, uint256 amount) public {
        kind = uint8(_bound(kind, 1, 2));
        vm.assume(newCode.length > 0 && keccak256(newCode) != userHash);
        OutcomeAssertions.AssertionSpec memory s = _spec(kind, address(token), REC, amount, 0);
        Call[] memory calls = _arr(_pre(s), _etch(user, newCode), _post(s));
        vm.expectRevert(
            abi.encodeWithSelector(OutcomeAssertions.CodeHashMutated.selector, userHash, keccak256(newCode))
        );
        _run(calls);
    }

    /// Any taskKind other than 1 or 2 records pre-state fine but never passes post (fail closed).
    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_unknownTaskKind_reverts(uint8 kind, uint256 amount) public {
        vm.assume(kind != 1 && kind != 2);
        OutcomeAssertions.AssertionSpec memory s = _spec(kind, address(token), REC, amount, 0);
        Call[] memory calls = _arr(_pre(s), _post(s));
        vm.expectRevert(OutcomeAssertions.UnknownTaskKind.selector);
        _run(calls);
    }
}
