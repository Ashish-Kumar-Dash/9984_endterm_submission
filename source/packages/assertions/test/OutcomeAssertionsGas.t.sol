// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../contracts/OutcomeAssertions.sol";
import {MockERC20} from "./MockERC20.sol";
import {AtomicBatchUser} from "./OutcomeAssertions.t.sol";

/// The same transfer without assertions, for the gas baseline.
contract PlainUser {
    receive() external payable {}

    function erc20Transfer(address token, address recipient, uint256 amount) external {
        MockERC20(token).transfer(recipient, amount);
    }

    function nativeTransfer(address recipient, uint256 amount) external {
        (bool ok, ) = recipient.call{value: amount}("");
        require(ok, "ETH transfer failed");
    }
}

interface GasVm {
    function deal(address, uint256) external;
}

/**
 * Gas cost of the on-chain outcome assertions (assertPre + assertPost around the action), against the same action without
 * them. Each side has its own token, recipient and account, so both run cold, as in a real transaction (a shared
 * token or recipient would be warm for the second call and look up to ~20k gas cheaper).
 * Run: forge test --match-contract OutcomeAssertionsGas -vv (the numbers are printed with console.log).
 */
contract OutcomeAssertionsGasTest {
    GasVm constant vm = GasVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant CONSOLE = 0x000000000000000000636F6e736F6c652e6c6f67;
    address constant RECIPIENT = address(0x2222222222222222222222222222222222222222);
    address constant PLAIN_RECIPIENT = address(0x4444444444444444444444444444444444444444);

    OutcomeAssertions assertions;
    MockERC20 token;
    MockERC20 plainToken;
    MockERC20[5] otherTokens; // with `token`, the 6 registry tokens of the Sepolia config
    AtomicBatchUser asserted;
    PlainUser plain;

    function setUp() public {
        assertions = new OutcomeAssertions();
        token = new MockERC20("Token A", "TKA");
        plainToken = new MockERC20("Token P", "TKP");
        for (uint256 i = 0; i < 5; i++) otherTokens[i] = new MockERC20("Registry", "REG");
        asserted = new AtomicBatchUser(assertions);
        plain = new PlainUser();
        token.mint(address(asserted), 1_000 ether);
        plainToken.mint(address(plain), 1_000 ether);
        vm.deal(address(asserted), 10 ether);
        vm.deal(address(plain), 10 ether);
    }

    function log(string memory label, uint256 v) internal view {
        (bool ok, ) = CONSOLE.staticcall(abi.encodeWithSignature("log(string,uint256)", label, v));
        ok;
    }

    /// `watched` pairs over `nTokens` token contracts: pair i is token i % nTokens with spender i / nTokens, as the builder
    /// enumerates registry tokens x known spenders.
    function spec(address tok, uint256 amount, uint256 watched, uint256 nTokens) internal view returns (OutcomeAssertions.AssertionSpec memory s) {
        OutcomeAssertions.AllowancePair[] memory w = new OutcomeAssertions.AllowancePair[](watched);
        for (uint256 i = 0; i < watched; i++) {
            uint256 t = i % nTokens;
            w[i] = OutcomeAssertions.AllowancePair({token: t == 0 ? address(token) : address(otherTokens[t - 1]), spender: address(uint160(0x3333 + i / nTokens))});
        }
        s = OutcomeAssertions.AssertionSpec({
            taskKind: 1, user: address(asserted), token: tok, recipientOrSpender: RECIPIENT, expectedAmount: amount,
            ethGasBudgetWei: tok == address(0) ? 0.01 ether : 0, expectedUserCodeHash: address(asserted).codehash, watchedAllowances: w
        });
    }

    function erc20Pair(uint256 watched, uint256 nTokens) internal {
        OutcomeAssertions.AssertionSpec memory s = spec(address(token), 1 ether, watched, nTokens);
        uint256 g0 = gasleft();
        plain.erc20Transfer(address(plainToken), PLAIN_RECIPIENT, 1 ether);
        uint256 base = g0 - gasleft();
        g0 = gasleft();
        asserted.executeErc20Transfer(s, address(token), RECIPIENT, 1 ether);
        uint256 withAssertions = g0 - gasleft();
        log("erc20 watched allowances", watched);
        log("  plain transfer gas", base);
        log("  with assertions gas", withAssertions);
        log("  overhead gas", withAssertions - base);
        require(withAssertions > base, "assertions cost gas");
    }

    function test_gas_erc20_0watched() public { erc20Pair(0, 1); }
    function test_gas_erc20_1watched() public { erc20Pair(1, 1); }
    function test_gas_erc20_3watched() public { erc20Pair(3, 1); }
    /// The Sepolia config: 6 registry tokens x 5 allowlisted spenders = 30 watched allowances on every transfer.
    function test_gas_erc20_sepolia_30watched() public { erc20Pair(30, 6); }
    /// After #187: an ERC-20 transfer watches only the moved token x the 5 spenders.
    function test_gas_erc20_sepolia_5watched() public { erc20Pair(5, 1); }

    function test_gas_native() public { nativePair(0, 1); }
    /// ETH still watches every pair (the recipient's code runs as the user): 30 with the Sepolia lists.
    function test_gas_native_sepolia_30watched() public { nativePair(30, 6); }

    function nativePair(uint256 watched, uint256 nTokens) internal {
        OutcomeAssertions.AssertionSpec memory s = spec(address(0), 1 ether, watched, nTokens);
        uint256 g0 = gasleft();
        plain.nativeTransfer(PLAIN_RECIPIENT, 1 ether);
        uint256 base = g0 - gasleft();
        g0 = gasleft();
        asserted.executeNativeTransfer(s, RECIPIENT, 1 ether);
        uint256 withAssertions = g0 - gasleft();
        log("native watched allowances", watched);
        log("  native plain transfer gas", base);
        log("  native with assertions gas", withAssertions);
        log("  native overhead gas", withAssertions - base);
        require(withAssertions > base, "assertions cost gas");
    }
}
