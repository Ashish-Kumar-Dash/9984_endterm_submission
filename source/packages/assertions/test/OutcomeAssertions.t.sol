// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../contracts/OutcomeAssertions.sol";
import {MockERC20} from "./MockERC20.sol";
import {FeeOnTransferToken} from "../contracts/test/FeeOnTransferToken.sol";

interface Vm {
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function deal(address, uint256) external;
    function expectRevert() external;
    function expectRevert(bytes4) external;
}

/**
 * Emulates a Smart Account or Multicall executing an atomic batch in a single transaction (§5.9, I-E1).
 */
contract AtomicBatchUser {
    OutcomeAssertions public immutable assertions;

    constructor(OutcomeAssertions _assertions) {
        assertions = _assertions;
    }

    receive() external payable {}

    function executeErc20Transfer(
        OutcomeAssertions.AssertionSpec calldata spec,
        address token,
        address recipient,
        uint256 amount
    ) external {
        assertions.assertPre(spec);
        MockERC20(token).transfer(recipient, amount);
        assertions.assertPost(spec);
    }

    function executeErc20TransferWithSneakyApproval(
        OutcomeAssertions.AssertionSpec calldata spec,
        address tokenTransfer,
        address recipient,
        uint256 amount,
        address tokenApprove,
        address spender,
        uint256 approveAmount
    ) external {
        assertions.assertPre(spec);
        MockERC20(tokenTransfer).transfer(recipient, amount);
        MockERC20(tokenApprove).approve(spender, approveAmount);
        assertions.assertPost(spec);
    }

    function executeNativeTransfer(
        OutcomeAssertions.AssertionSpec calldata spec,
        address recipient,
        uint256 amount
    ) external {
        assertions.assertPre(spec);
        (bool ok, ) = recipient.call{value: amount}("");
        require(ok, "ETH transfer failed");
        assertions.assertPost(spec);
    }

    function executeApprove(
        OutcomeAssertions.AssertionSpec calldata spec,
        address token,
        address spender,
        uint256 amount
    ) external {
        assertions.assertPre(spec);
        MockERC20(token).approve(spender, amount);
        assertions.assertPost(spec);
    }

    function executeCaveatTransfer(
        bytes calldata terms,
        address token,
        address recipient,
        uint256 amount
    ) external {
        bytes memory empty = "";
        assertions.beforeHook(terms, empty, bytes32(0), empty, bytes32(0), address(this), msg.sender);
        MockERC20(token).transfer(recipient, amount);
        assertions.afterHook(terms, empty, bytes32(0), empty, bytes32(0), address(this), msg.sender);
    }
}

contract OutcomeAssertionsTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    OutcomeAssertions assertions;
    MockERC20 tokenA;
    MockERC20 tokenB;
    AtomicBatchUser userAccount;

    address constant RECIPIENT = address(0x2222222222222222222222222222222222222222);
    address constant SPENDER = address(0x3333333333333333333333333333333333333333);
    address constant ATTACKER = address(0x9999999999999999999999999999999999999999);

    function setUp() public {
        assertions = new OutcomeAssertions();
        tokenA = new MockERC20("Token A", "TKA");
        tokenB = new MockERC20("Token B", "TKB");
        userAccount = new AtomicBatchUser(assertions);

        vm.deal(address(userAccount), 100 ether);
        tokenA.mint(address(userAccount), 1_000_000 ether);
        tokenB.mint(address(userAccount), 1_000_000 ether);
    }

    // =========================================================================
    // 1. ERC-20 Transfer Tests (Atomic Batch Execution)
    // =========================================================================

    function test_erc20TransferSuccess() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](1);
        watched[0] = OutcomeAssertions.AllowancePair({token: address(tokenB), spender: SPENDER});

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 100 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        userAccount.executeErc20Transfer(spec, address(tokenA), RECIPIENT, 100 ether);
        require(tokenA.balanceOf(RECIPIENT) == 100 ether, "Recipient balance mismatch");
    }

    function test_erc20Transfer_revertsIfRecipientDeltaMismatch() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 100 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        // Transferred 50 ether instead of 100 ether
        vm.expectRevert();
        userAccount.executeErc20Transfer(spec, address(tokenA), RECIPIENT, 50 ether);
    }

    function test_erc20Transfer_revertsIfWatchedAllowanceMutated() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](1);
        watched[0] = OutcomeAssertions.AllowancePair({token: address(tokenB), spender: SPENDER});

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 100 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        // Transfer succeeded, but sneakily raised allowance on tokenB for SPENDER!
        vm.expectRevert();
        userAccount.executeErc20TransferWithSneakyApproval(
            spec,
            address(tokenA),
            RECIPIENT,
            100 ether,
            address(tokenB),
            SPENDER,
            50 ether
        );
    }

    // =========================================================================
    // 2. Native ETH Transfer Tests
    // =========================================================================

    function test_nativeTransferSuccess() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(0), // Native ETH
            recipientOrSpender: RECIPIENT,
            expectedAmount: 1 ether,
            ethGasBudgetWei: 0.01 ether,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        userAccount.executeNativeTransfer(spec, RECIPIENT, 1 ether);
        require(RECIPIENT.balance == 1 ether, "Recipient ETH balance mismatch");
    }

    /// Found by the Halmos proof check_unknownTaskKindNeverPasses: a taskKind other than 1 or 2 skipped every
    /// postcondition, so a batch could send the user's tokens anywhere and still pass.
    function test_unknownTaskKind_reverts() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 3,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 100 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        vm.expectRevert(OutcomeAssertions.UnknownTaskKind.selector);
        userAccount.executeErc20Transfer(spec, address(tokenA), ATTACKER, 100 ether);
    }

    // =========================================================================
    // 3. Atomicity (EIP-1153) & Caller Guard Tests
    // =========================================================================

    function test_nonAtomicExecution_revertsIfNoPreState() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 100 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        // Calling assertPost directly without assertPre (non-atomic separate tx)
        vm.prank(address(userAccount));
        vm.expectRevert();
        assertions.assertPost(spec);
    }

    function test_callerNotUser_reverts() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 100 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        // Impersonator / non-user attempts to call assertPre
        vm.prank(ATTACKER);
        vm.expectRevert();
        assertions.assertPre(spec);
    }

    // =========================================================================
    // 4. Approval Tests
    // =========================================================================

    function test_approveSuccess() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 2, // APPROVE
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: SPENDER,
            expectedAmount: 500 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        userAccount.executeApprove(spec, address(tokenA), SPENDER, 500 ether);
        require(tokenA.allowance(address(userAccount), SPENDER) == 500 ether, "Allowance mismatch");
    }

    function test_revokeApprovalSuccess() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 2, // REVOKE
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: SPENDER,
            expectedAmount: 0,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        userAccount.executeApprove(spec, address(tokenA), SPENDER, 0);
        require(tokenA.allowance(address(userAccount), SPENDER) == 0, "Revoke allowance mismatch");
    }

    // =========================================================================
    // 5. Adversarial Scenarios (§11.3, BC1 C5, BC2)
    // =========================================================================

    function test_adversarial_feeOnTransfer_detectedAndReverted() public {
        FeeOnTransferToken feeToken = new FeeOnTransferToken();
        feeToken.mint(address(userAccount), 1000 ether);

        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);

        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(feeToken),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 100 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        // Recipient will only receive 90 ether due to 10% transfer fee
        // OutcomeAssertions MUST detect the delta mismatch and revert!
        vm.expectRevert();
        userAccount.executeErc20Transfer(spec, address(feeToken), RECIPIENT, 100 ether);
    }

    function test_selfTransfer_reverts() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);
        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: address(userAccount), // Self transfer
            expectedAmount: 10 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        vm.expectRevert(OutcomeAssertions.SelfTransferNotPermitted.selector);
        vm.prank(address(userAccount));
        assertions.assertPre(spec);
    }

    function test_caveatEnforcer_hooksSuccess() public {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);
        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(userAccount),
            token: address(tokenA),
            recipientOrSpender: RECIPIENT,
            expectedAmount: 50 ether,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(userAccount).codehash,
            watchedAllowances: watched
        });

        bytes memory terms = abi.encode(spec);
        userAccount.executeCaveatTransfer(terms, address(tokenA), RECIPIENT, 50 ether);
        require(tokenA.balanceOf(RECIPIENT) == 50 ether, "Recipient balance mismatch after caveat hook");
    }
}
