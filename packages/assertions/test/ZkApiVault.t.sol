// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ZkApiVault} from "../contracts/zkapi/ZkApiVault.sol";

interface Vm {
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function deal(address, uint256) external;
    function roll(uint256) external;
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function addr(uint256) external returns (address);
    function expectRevert() external;
    function expectRevert(bytes memory) external;
}

contract ZkApiVaultTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    ZkApiVault public vault;

    address public operator;
    uint256 public constant OPERATOR_PK = 0xA11CE_0987654321;

    address public constant ALICE = address(0xA11CE);
    address public constant BOB = address(0xB0B);

    uint256 public constant ESCAPE_COOLDOWN = 10;

    function setUp() public {
        operator = vm.addr(OPERATOR_PK);
        vault = new ZkApiVault(operator, ESCAPE_COOLDOWN);
        vm.deal(ALICE, 10 ether);
        vm.deal(BOB, 10 ether);
    }

    function test_deposit_success() public {
        bytes32 commitment = keccak256("note_commitment_1");
        vm.prank(ALICE);
        uint32 leafIndex = vault.deposit{value: 1 ether}(commitment);

        assert(leafIndex == 0);
        assert(vault.commitmentCount() == 1);
        assert(vault.getCommitment(0) == commitment);
        assert(vault.depositAmounts(commitment) == 1 ether);
        assert(address(vault).balance == 1 ether);
    }

    function test_deposit_zero_reverts() public {
        bytes32 commitment = keccak256("note_commitment_zero");
        vm.prank(ALICE);
        vm.expectRevert();
        vault.deposit{value: 0}(commitment);
    }

    function test_deposit_duplicate_reverts() public {
        bytes32 commitment = keccak256("note_commitment_dup");
        vm.prank(ALICE);
        vault.deposit{value: 1 ether}(commitment);

        vm.prank(ALICE);
        vm.expectRevert();
        vault.deposit{value: 1 ether}(commitment);
    }

    function test_mutualClose_success() public {
        bytes32 commitment = keccak256("note_commitment_mc");
        vm.prank(ALICE);
        vault.deposit{value: 1 ether}(commitment);

        bytes32 nullifier = keccak256("nullifier_mc_1");
        uint256 userAmount = 0.8 ether;
        uint256 operatorAmount = 0.2 ether;
        uint256 nonce = 101;

        bytes memory sig = signMutualClose(nullifier, ALICE, userAmount, operatorAmount, nonce, address(vault), OPERATOR_PK);

        uint256 aliceBalBefore = ALICE.balance;
        uint256 opBalBefore = operator.balance;

        vault.mutualClose(nullifier, payable(ALICE), userAmount, operatorAmount, nonce, sig);

        assert(ALICE.balance == aliceBalBefore + userAmount);
        assert(operator.balance == opBalBefore + operatorAmount);
        assert(vault.isNullifierSpent(nullifier) == true);
    }

    function test_mutualClose_nullifierReplay_reverts() public {
        bytes32 commitment = keccak256("note_commitment_replay");
        vm.prank(ALICE);
        vault.deposit{value: 2 ether}(commitment);

        bytes32 nullifier = keccak256("nullifier_replay");
        uint256 userAmount = 0.5 ether;
        uint256 operatorAmount = 0.1 ether;
        uint256 nonce = 201;

        bytes memory sig = signMutualClose(nullifier, ALICE, userAmount, operatorAmount, nonce, address(vault), OPERATOR_PK);
        vault.mutualClose(nullifier, payable(ALICE), userAmount, operatorAmount, nonce, sig);

        // Attempt replay with new nonce but same nullifier
        uint256 nonce2 = 202;
        bytes memory sig2 = signMutualClose(nullifier, ALICE, userAmount, operatorAmount, nonce2, address(vault), OPERATOR_PK);
        vm.expectRevert();
        vault.mutualClose(nullifier, payable(ALICE), userAmount, operatorAmount, nonce2, sig2);
    }

    function test_mutualClose_tamperedSignature_reverts() public {
        bytes32 commitment = keccak256("note_commitment_tamper");
        vm.prank(ALICE);
        vault.deposit{value: 1 ether}(commitment);

        bytes32 nullifier = keccak256("nullifier_tamper");
        uint256 userAmount = 0.8 ether;
        uint256 operatorAmount = 0.2 ether;
        uint256 nonce = 301;

        // Sign with non-operator key
        uint256 fakeKey = 0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef;
        bytes memory badSig = signMutualClose(nullifier, ALICE, userAmount, operatorAmount, nonce, address(vault), fakeKey);

        vm.expectRevert();
        vault.mutualClose(nullifier, payable(ALICE), userAmount, operatorAmount, nonce, badSig);
    }

    function test_escapeWithdrawal_lifecycle() public {
        bytes32 commitment = keccak256("note_commitment_escape");
        vm.prank(ALICE);
        vault.deposit{value: 1 ether}(commitment);

        bytes32 nullifier = keccak256("nullifier_escape_1");
        uint256 escapeAmount = 1 ether;

        // 1. Initiate escape
        vm.prank(ALICE);
        vault.initiateEscapeWithdrawal(nullifier, payable(ALICE), escapeAmount, "");

        // 2. Early finalize must revert
        vm.expectRevert();
        vault.finalizeEscapeWithdrawal(nullifier);

        // 3. Roll blocks to advance past escapeCooldownBlocks
        vm.roll(block.number + ESCAPE_COOLDOWN + 1);

        // 4. Finalize succeeds
        uint256 aliceBalBefore = ALICE.balance;
        vault.finalizeEscapeWithdrawal(nullifier);

        assert(ALICE.balance == aliceBalBefore + escapeAmount);
        assert(vault.isNullifierSpent(nullifier) == true);

        // 5. Duplicate finalize reverts
        vm.expectRevert();
        vault.finalizeEscapeWithdrawal(nullifier);
    }

    function test_escapeWithdrawal_operatorChallenge() public {
        bytes32 commitment = keccak256("note_commitment_challenge");
        vm.prank(ALICE);
        vault.deposit{value: 1 ether}(commitment);

        bytes32 nullifier = keccak256("nullifier_challenge");
        vm.prank(ALICE);
        vault.initiateEscapeWithdrawal(nullifier, payable(ALICE), 1 ether, "");

        // Operator challenges before cooldown
        vm.prank(operator);
        vault.challengeEscapeWithdrawal(nullifier, "FRAUDULENT_REQUEST");

        // Roll past cooldown
        vm.roll(block.number + ESCAPE_COOLDOWN + 1);

        // Finalize must revert since request was cancelled
        vm.expectRevert();
        vault.finalizeEscapeWithdrawal(nullifier);
    }

    function signMutualClose(
        bytes32 nullifier,
        address recipient,
        uint256 userAmount,
        uint256 operatorAmount,
        uint256 nonce,
        address vaultAddr,
        uint256 privKey
    ) internal returns (bytes memory) {
        bytes32 innerHash = keccak256(abi.encodePacked(nullifier, recipient, userAmount, operatorAmount, nonce, vaultAddr));
        bytes32 messageHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", innerHash));

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privKey, messageHash);
        return abi.encodePacked(r, s, v);
    }
}
