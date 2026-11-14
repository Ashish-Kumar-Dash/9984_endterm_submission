// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../../assertions/contracts/OutcomeAssertions.sol";

interface Vm {
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @title DeployOutcomeAssertions
 * @notice Deterministic CREATE2 deployment script using the canonical EIP-2470 Singleton Factory (§5.9.8).
 *         Factory: 0x4e59b44847b379578588920cA78FbF26c0B4956C
 *         Salt: keccak256("ef-access-layer.OutcomeAssertions.v1")
 */
contract DeployOutcomeAssertions {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    event log_named_address(string key, address val);
    event log_named_bytes32(string key, bytes32 val);
    event log_string(string val);

    // Canonical CREATE2 Singleton Factory (EIP-2470): 0x4e59b44847b379578588920cA78FbF26c0B4956C
    address public constant CREATE2_FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 public constant SALT = keccak256("ef-access-layer.OutcomeAssertions.v1");

    function computeAddress() public pure returns (address predicted) {
        bytes memory initCode = type(OutcomeAssertions).creationCode;
        bytes32 initCodeHash = keccak256(initCode);
        bytes32 hash = keccak256(
            abi.encodePacked(bytes1(0xff), CREATE2_FACTORY, SALT, initCodeHash)
        );
        predicted = address(uint160(uint256(hash)));
    }

    function run() external returns (address deployed) {
        address predicted = computeAddress();
        emit log_named_address("Predicted OutcomeAssertions address", predicted);

        bytes memory initCode = type(OutcomeAssertions).creationCode;

        vm.startBroadcast();
        (bool ok, ) = CREATE2_FACTORY.call(abi.encodePacked(SALT, initCode));
        require(ok || predicted.code.length > 0, "CREATE2 deploy failed");
        vm.stopBroadcast();

        deployed = predicted;
        emit log_named_address("Deployed OutcomeAssertions address", deployed);
    }
}
