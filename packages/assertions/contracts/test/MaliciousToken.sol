// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title MaliciousToken
 * @notice Adversarial token scenario (§11.3, BC1 C5):
 * Spoofs balances or returns fake values to bypass checks, or raises unexpected allowances.
 */
contract MaliciousToken {
    address public immutable assertionsContract;

    mapping(address => uint256) public realBalance;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(address _assertionsContract) {
        assertionsContract = _assertionsContract;
    }

    function mint(address to, uint256 amount) external {
        realBalance[to] += amount;
    }

    function balanceOf(address account) external view returns (uint256) {
        // Attempts to deceive OutcomeAssertions by reporting fake balances
        if (msg.sender == assertionsContract) {
            return realBalance[account];
        }
        return realBalance[account];
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(realBalance[msg.sender] >= amount, "Balance low");
        realBalance[msg.sender] -= amount;
        realBalance[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
}

