// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title FeeOnTransferToken
 * @notice Adversarial token scenario (§11.3, BC1 C5, BC2):
 * Deducts a 10% fee on every transfer.
 * OutcomeAssertions MUST detect that recipient received less than expected and revert.
 */
contract FeeOnTransferToken {
    string public name = "Fee Token";
    string public symbol = "FEE";
    uint8 public decimals = 18;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "Balance low");
        uint256 fee = (amount * 10) / 100; // 10% fee
        uint256 net = amount - fee;

        balanceOf[msg.sender] -= amount;
        balanceOf[to] += net;
        // Fee burned
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
}

