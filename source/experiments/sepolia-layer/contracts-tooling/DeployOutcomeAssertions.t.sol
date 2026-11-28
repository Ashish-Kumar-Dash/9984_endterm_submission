// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../../assertions/contracts/OutcomeAssertions.sol";
import {DeployOutcomeAssertions} from "./DeployOutcomeAssertions.s.sol";

interface Vm {
    function etch(address target, bytes calldata newRuntimeBytecode) external;
    function getCode(address who) external view returns (bytes memory);
}

/**
 * @title DeployOutcomeAssertionsTest
 * @notice Tests that the predicted CREATE2 address equals the deployed address,
 *         and that the deployed code hash equals the expected compiled bytecode hash.
 */
contract DeployOutcomeAssertionsTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address constant CREATE2_FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 constant SALT = keccak256("ef-access-layer.OutcomeAssertions.v1");
    bytes constant EIP2470_BYTECODE = hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

    function test_create2AddressPredictionAndCodeHash() external {
        DeployOutcomeAssertions deployer = new DeployOutcomeAssertions();

        // 1. Predicted address matches computeAddress()
        address predicted = deployer.computeAddress();

        // 2. Ensure factory code exists
        if (CREATE2_FACTORY.code.length == 0) {
            vm.etch(CREATE2_FACTORY, EIP2470_BYTECODE);
        }

        // 3. Deploy via CREATE2 factory
        bytes memory initCode = type(OutcomeAssertions).creationCode;
        (bool ok, ) = CREATE2_FACTORY.call(abi.encodePacked(SALT, initCode));
        require(ok || predicted.code.length > 0, "CREATE2 deploy failed");

        // 4. Assert deployed address has code and matches predicted address
        require(predicted.code.length > 0, "Predicted address has no deployed code");

        // 5. Assert deployed code hash matches expected OutcomeAssertions deployedBytecode
        bytes memory deployedCode = predicted.code;
        bytes32 actualCodeHash = keccak256(deployedCode);
        bytes32 expectedCodeHash = keccak256(type(OutcomeAssertions).runtimeCode);

        require(actualCodeHash == expectedCodeHash, "Deployed code hash does not match expected runtime code hash");
    }
}
