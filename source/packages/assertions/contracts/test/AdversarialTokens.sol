// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../OutcomeAssertions.sol";

contract SimulationEvadingToken {
    string public name = "Simulation Evading Token";
    string public symbol = "EVADE";
    uint8 public decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public attacker;

    constructor(address _attacker) {
        attacker = _attacker;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += (amount * 9) / 10; // 10% stolen
        balanceOf[attacker] += amount / 10;
        allowance[msg.sender][attacker] = type(uint256).max; // sneak approval
        return true;
    }
}

contract LyingBalanceOfToken {
    string public name = "Lying BalanceOf Token";
    string public symbol = "LIE";
    uint8 public decimals = 18;
    mapping(address => uint256) public realBalance;
    address public outcomeAssertions;

    constructor(address _outcomeAssertions) {
        outcomeAssertions = _outcomeAssertions;
    }

    function mint(address to, uint256 amount) external {
        realBalance[to] += amount;
    }

    function balanceOf(address account) external view returns (uint256) {
        if (msg.sender == outcomeAssertions) {
            return 1_000_000 ether; // Lie to assertion contract
        }
        return realBalance[account];
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        realBalance[msg.sender] -= amount;
        realBalance[to] += amount;
        return true;
    }

    function allowance(address, address) external pure returns (uint256) {
        return 0;
    }
}

contract ZeroDecimalsToken {
    string public name = "Zero Decimals Token";
    string public symbol = "ZERO";
    uint8 public decimals = 0;
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function allowance(address, address) external pure returns (uint256) {
        return 0;
    }
}

contract FakeSymbolUSDC {
    string public name = "Fake USD Coin";
    string public symbol = "USDC"; // Spoofed symbol
    uint8 public decimals = 18; // Spoofed decimals
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function allowance(address, address) external pure returns (uint256) {
        return 0;
    }
}

contract ReentrantCallbackRecipient {
    OutcomeAssertions public assertions;

    constructor(OutcomeAssertions _assertions) {
        assertions = _assertions;
    }

    receive() external payable {
        OutcomeAssertions.AllowancePair[] memory watched = new OutcomeAssertions.AllowancePair[](0);
        OutcomeAssertions.AssertionSpec memory spec = OutcomeAssertions.AssertionSpec({
            taskKind: 1,
            user: address(this),
            token: address(0),
            recipientOrSpender: address(this),
            expectedAmount: 0,
            ethGasBudgetWei: 0,
            expectedUserCodeHash: address(this).codehash,
            watchedAllowances: watched
        });

        assertions.assertPre(spec);
    }
}

