// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../contracts/OutcomeAssertions.sol";
import {MockERC20} from "./MockERC20.sol";
import {Batcher, Call} from "./OutcomeAssertionsFuzz.t.sol";

/**
 * Drives random pre / transfer / approve / post sequences by 3 users x 3 specs against a plain-Solidity
 * reference model. Each Foundry handler call is its own transaction (transient storage is wiped between
 * them), so run() executes a whole random sequence inside ONE call; the model is reset at its start.
 *
 * Users share two recipients and the same tokens, so one user's transfers really do disturb another user's
 * deltas, and all 9 (user, spec) keys live in the same transient storage.
 */
contract OutcomeAssertionsSequence {
    uint256 constant USERS = 3;
    uint256 constant SPECS = 3;
    bytes4 constant PANIC = 0x4e487b71;
    address constant SPENDER = address(0x3333333333333333333333333333333333333333);

    OutcomeAssertions public immutable assertions;
    MockERC20 public immutable tokenA;
    MockERC20 public immutable tokenB;
    address[USERS] public actors;
    address[2] public recs = [address(0x2222222222222222222222222222222222222222), address(0x5555555555555555555555555555555555555555)];

    struct Key {
        uint8 flag; // 0 = none, 1 = pre recorded, 2 = consumed by a successful post
        uint256 preUser;
        uint256 preRec;
        uint256 preAllow;
    }

    Key[USERS * SPECS] model;

    uint256 public violations;
    uint256 public lastBad; bytes4 public lastA; bytes4 public lastB;
    uint256 public preOk;
    uint256 public postOk;
    uint256 public postRejected;

    constructor(OutcomeAssertions a, MockERC20 tA, MockERC20 tB) {
        assertions = a;
        tokenA = tA;
        tokenB = tB;
        for (uint256 i = 0; i < USERS; ++i) {
            actors[i] = address(new Batcher());
            tA.mint(actors[i], 1e12);
        }
    }

    function _spec(uint256 u, uint256 s) internal view returns (OutcomeAssertions.AssertionSpec memory sp) {
        sp.taskKind = 1;
        sp.user = actors[u];
        sp.token = address(tokenA);
        sp.recipientOrSpender = recs[s % 2];
        sp.expectedAmount = 10 * (s + 1);
        sp.expectedUserCodeHash = actors[u].codehash;
        sp.watchedAllowances = new OutcomeAssertions.AllowancePair[](1);
        sp.watchedAllowances[0] = OutcomeAssertions.AllowancePair(address(tokenB), SPENDER);
    }

    /// Executes one call as `actor`; returns 0 on success, else the revert selector.
    function _as(address actor, address to, bytes memory data) internal returns (bytes4 sel, bool ok) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call(to, data);
        try Batcher(actor).exec(calls) {
            return (bytes4(0), true);
        } catch (bytes memory err) {
            return (bytes4(err), false);
        }
    }

    function _bad(uint256 code, bytes4 a, bytes4 b) internal {
        violations++;
        lastBad = code; lastA = a; lastB = b;
    }

    function _pre(uint256 u, uint256 s) internal {
        Key storage k = model[u * SPECS + s];
        (bytes4 sel, bool ok) =
            _as(actors[u], address(assertions), abi.encodeCall(assertions.assertPre, (_spec(u, s))));
        if (k.flag == 0) {
            // (b) isolation: nobody else's pre can make this key look recorded
            if (!ok) return _bad(1, sel, 0);
            k.flag = 1;
            k.preUser = tokenA.balanceOf(actors[u]);
            k.preRec = tokenA.balanceOf(recs[s % 2]);
            k.preAllow = tokenB.allowance(actors[u], SPENDER);
            preOk++;
        } else if (ok || sel != OutcomeAssertions.PreStateAlreadyRecorded.selector) {
            _bad(2, sel, 0); // (c) a recorded or consumed key must not be recordable again in the same tx
        }
    }

    /// What the contract must answer, derived only from the model and live balances.
    function _expected(uint256 u, uint256 s) internal view returns (bytes4) {
        Key storage k = model[u * SPECS + s];
        if (k.flag != 1) return OutcomeAssertions.MissingPreStateNonAtomicExecution.selector;
        uint256 amount = 10 * (s + 1);
        uint256 rec = tokenA.balanceOf(recs[s % 2]);
        if (rec < k.preRec) return PANIC; // sol:146-147 underflow in the error argument
        if (rec - k.preRec != amount) return OutcomeAssertions.RecipientDeltaMismatch.selector;
        uint256 usr = tokenA.balanceOf(actors[u]);
        if (usr > k.preUser || k.preUser - usr != amount) return OutcomeAssertions.UserDeltaMismatch.selector;
        if (tokenB.allowance(actors[u], SPENDER) != k.preAllow) {
            return OutcomeAssertions.AllowancePostconditionFailed.selector;
        }
        return bytes4(0);
    }

    function _post(uint256 u, uint256 s) internal {
        bytes4 want = _expected(u, s);
        (bytes4 sel, bool ok) =
            _as(actors[u], address(assertions), abi.encodeCall(assertions.assertPost, (_spec(u, s))));
        // (a) passes exactly when the observed deltas equal the spec, else the exact predicted error
        if (want == bytes4(0)) {
            if (!ok) return _bad(3, sel, 0);
            model[u * SPECS + s].flag = 2;
            postOk++;
        } else {
            if (ok || sel != want) return _bad(4, sel, want);
            postRejected++;
        }
    }

    function run(uint256 seed) external {
        // ponytail: model is rebuilt per run because transient storage does not survive between txs
        delete model;
        uint256 n = 1 + seed % 12;
        // most ops hit one focus (user, spec) so pre -> exact transfer -> post sequences actually occur
        uint256 fu = (seed >> 4) % USERS;
        uint256 fs = (seed >> 12) % SPECS;
        for (uint256 i = 0; i < n; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 op = seed % 7;
            uint256 u = (seed >> 8) % USERS;
            uint256 s = (seed >> 16) % SPECS;
            if ((seed >> 60) % 4 != 0) (u, s) = (fu, fs);
            if (op < 2) {
                _pre(u, s);
            } else if (op < 4) {
                _post(u, s);
            } else if (op < 6) {
                // 3 in 4 times the exact transfer spec (u, s) asks for; otherwise noise to a user or recipient
                uint256 r = (seed >> 24) % 8;
                uint256 amt = r < 6 ? 10 * (s + 1) : r < 7 ? 10 * (1 + r % 3) : (seed >> 32) % 60;
                uint256 t = (seed >> 40) % (USERS + 2);
                address to = r < 6 ? recs[s % 2] : t < USERS ? actors[t] : recs[t - USERS];
                if (to == actors[u]) to = recs[0];
                _as(actors[u], address(tokenA), abi.encodeCall(MockERC20.transfer, (to, amt)));
            } else {
                _as(actors[u], address(tokenB), abi.encodeCall(MockERC20.approve, (SPENDER, (seed >> 24) % 3)));
            }
        }
    }
}

/**
 * Foundry clears transient storage after every call made directly from the fuzzed/test contract, so the
 * handler only forwards: the Sequence's own calls then sit one level deeper and keep EIP-1153 state.
 */
contract OutcomeAssertionsHandler {
    OutcomeAssertionsSequence public immutable seq;

    constructor(OutcomeAssertionsSequence s) {
        seq = s;
    }

    function run(uint256 seed) external {
        seq.run(seed);
    }
}

contract OutcomeAssertionsInvariantTest {
    OutcomeAssertionsHandler handler;
    OutcomeAssertionsSequence seq;

    function setUp() public {
        OutcomeAssertions a = new OutcomeAssertions();
        seq = new OutcomeAssertionsSequence(a, new MockERC20("A", "A"), new MockERC20("B", "B"));
        handler = new OutcomeAssertionsHandler(seq);
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(handler);
    }

    /// forge-config: default.invariant.runs = 512
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = false
    function invariant_contractAlwaysMatchesModel() public view {
        require(seq.violations() == 0, string(abi.encodePacked("diverged code ", seq.lastBad() + 48, " ", seq.lastA(), " ", seq.lastB())));
    }
}
