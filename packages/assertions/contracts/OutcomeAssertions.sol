// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20RegistryToken {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

/**
 * @title OutcomeAssertions (v2.1)
 * @notice Immutable, CREATE2-deployed EIP-7906 emulation contract (§5.9).
 *         Enforces intent-derived postconditions using EIP-1153 transient storage.
 */
contract OutcomeAssertions {
    struct AllowancePair {
        address token;
        address spender;
    }

    struct AssertionSpec {
        uint8 taskKind;              // 1 = TRANSFER (T1/T5), 2 = APPROVE/REVOKE (T2)
        address user;
        address token;               // address(0) for native ETH
        address recipientOrSpender;
        uint256 expectedAmount;      // exact transfer amount OR exact post-approval bound
        uint256 ethGasBudgetWei;     // max gas allowance for native ETH transfer (§5.9.2, M10)
        bytes32 expectedUserCodeHash;// EIP-7702 delegation/codehash invariant
        AllowancePair[] watchedAllowances; // (registry tokens x known spenders) enumerated from intent+registry
    }

    error CallerNotUser();
    error PreStateAlreadyRecorded();
    error MissingPreStateNonAtomicExecution();
    error CodeHashMutated(bytes32 expected, bytes32 actual);
    error RecipientDeltaMismatch(uint256 expected, uint256 actual);
    error UserDeltaMismatch(uint256 minExpected, uint256 maxExpected, uint256 actualDecrease);
    error AllowancePostconditionFailed(address token, address spender, uint256 expected, uint256 actual);

    function _deriveBaseSlot(address caller, AssertionSpec calldata spec) internal pure returns (uint256) {
        bytes32 specHash = keccak256(abi.encode(spec));
        return uint256(keccak256(abi.encode(caller, specHash)));
    }

    /**
     * @notice Call #1 in atomic batch: stores pre-state in transient storage (EIP-1153) at most once per key.
     */
    function assertPre(AssertionSpec calldata spec) external {
        if (msg.sender != spec.user) revert CallerNotUser();

        uint256 baseSlot = _deriveBaseSlot(msg.sender, spec);
        uint256 alreadyRecorded;
        assembly {
            alreadyRecorded := tload(baseSlot)
        }
        // I-E1: At most once per (msg.sender, keccak(spec)) key per transaction
        if (alreadyRecorded != 0) revert PreStateAlreadyRecorded();

        uint256 preUserBal = spec.token == address(0)
            ? spec.user.balance
            : IERC20RegistryToken(spec.token).balanceOf(spec.user);

        uint256 preRecBal = spec.token == address(0)
            ? spec.recipientOrSpender.balance
            : IERC20RegistryToken(spec.token).balanceOf(spec.recipientOrSpender);

        assembly {
            tstore(baseSlot, 1) // 1 = Pre-state exists in this transaction
            tstore(add(baseSlot, 1), preUserBal)
            tstore(add(baseSlot, 2), preRecBal)
        }

        // Snapshot enumerated (registry tokens x known spenders) allowances for T1/T5
        uint256 len = spec.watchedAllowances.length;
        for (uint256 i = 0; i < len; ++i) {
            uint256 aVal = IERC20RegistryToken(spec.watchedAllowances[i].token).allowance(
                spec.user,
                spec.watchedAllowances[i].spender
            );
            uint256 aSlot = baseSlot + 3 + i;
            assembly {
                tstore(aSlot, aVal)
            }
        }
    }

    /**
     * @notice Call #3 in atomic batch: reverts if pre-state is missing (non-atomic) or any postcondition fails.
     */
    function assertPost(AssertionSpec calldata spec) external {
        if (msg.sender != spec.user) revert CallerNotUser();

        uint256 baseSlot = _deriveBaseSlot(msg.sender, spec);
        uint256 preStateFlag;
        uint256 preUserBal;
        uint256 preRecBal;

        assembly {
            preStateFlag := tload(baseSlot)
            preUserBal := tload(add(baseSlot, 1))
            preRecBal := tload(add(baseSlot, 2))
            // Consume pre-state flag (2 = consumed, so replay in same tx also fails)
            tstore(baseSlot, 2)
        }

        // I-E1: Reverts if wallet ran calls non-atomically across separate transactions
        if (preStateFlag != 1) revert MissingPreStateNonAtomicExecution();

        // 1. Account code / EIP-7702 delegation unchanged
        if (spec.user.codehash != spec.expectedUserCodeHash) {
            revert CodeHashMutated(spec.expectedUserCodeHash, spec.user.codehash);
        }

        if (spec.taskKind == 1) {
            // T1 / T5 Transfer Postconditions
            uint256 postUserBal = spec.token == address(0)
                ? spec.user.balance
                : IERC20RegistryToken(spec.token).balanceOf(spec.user);
            uint256 postRecBal = spec.token == address(0)
                ? spec.recipientOrSpender.balance
                : IERC20RegistryToken(spec.token).balanceOf(spec.recipientOrSpender);

            // Δbalance(recipient, token) == amount
            if (postRecBal < preRecBal || (postRecBal - preRecBal) != spec.expectedAmount) {
                revert RecipientDeltaMismatch(spec.expectedAmount, postRecBal - preRecBal);
            }

            // Δbalance(user, token) == -amount (for ETH: >= -amount - gas budget)
            if (postUserBal > preUserBal) {
                revert UserDeltaMismatch(spec.expectedAmount, spec.expectedAmount, 0);
            }
            uint256 userDecrease = preUserBal - postUserBal;
            uint256 maxAllowedDecrease = spec.token == address(0)
                ? spec.expectedAmount + spec.ethGasBudgetWei
                : spec.expectedAmount;

            if (userDecrease < spec.expectedAmount || userDecrease > maxAllowedDecrease) {
                revert UserDeltaMismatch(spec.expectedAmount, maxAllowedDecrease, userDecrease);
            }

            // Verify zero allowance change across all enumerated (registry tokens x known spenders)
            uint256 len = spec.watchedAllowances.length;
            for (uint256 i = 0; i < len; ++i) {
                uint256 preAllowance;
                uint256 aSlot = baseSlot + 3 + i;
                assembly {
                    preAllowance := tload(aSlot)
                }
                uint256 postAllowance = IERC20RegistryToken(spec.watchedAllowances[i].token).allowance(
                    spec.user,
                    spec.watchedAllowances[i].spender
                );
                if (postAllowance != preAllowance) {
                    revert AllowancePostconditionFailed(
                        spec.watchedAllowances[i].token,
                        spec.watchedAllowances[i].spender,
                        preAllowance,
                        postAllowance
                    );
                }
            }
        } else if (spec.taskKind == 2) {
            // T2 Approve / Revoke Postcondition: allowance(user, spender) == bound
            uint256 postAllowance = IERC20RegistryToken(spec.token).allowance(
                spec.user,
                spec.recipientOrSpender
            );
            if (postAllowance != spec.expectedAmount) {
                revert AllowancePostconditionFailed(
                    spec.token,
                    spec.recipientOrSpender,
                    spec.expectedAmount,
                    postAllowance
                );
            }
        }
    }
}

