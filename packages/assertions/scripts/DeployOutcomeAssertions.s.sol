// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OutcomeAssertions} from "../contracts/OutcomeAssertions.sol";

interface IImmutableCreate2Factory {
    function safeCreate2(bytes32 salt, bytes calldata initCode) external payable returns (address deploymentAddress);
    function hasBeenDeployed(address deploymentAddress) external view returns (bool);
    function findCreate2Address(bytes32 salt, bytes calldata initCode) external view returns (address deploymentAddress);
}

/**
 * @title DeployOutcomeAssertionsScript
 * @notice Deploys OutcomeAssertions deterministically via the Arachnid CREATE2 factory (§5.9.8).
 *         Deployer address: 0x4e59b44847b379578588920cA78FbF26c0B4956C
 *         Salt: bytes32(0)
 */
contract DeployOutcomeAssertionsScript {
    address constant CREATE2_FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 constant SALT = bytes32(0);

    function run() external returns (address deployedAddress) {
        bytes memory creationCode = type(OutcomeAssertions).creationCode;

        // Deploy via standard factory
        (bool ok, bytes memory data) = CREATE2_FACTORY.call(abi.encodePacked(SALT, creationCode));
        if (ok && data.length == 20) {
            deployedAddress = abi.decode(data, (address));
        } else {
            // Direct deployment if factory absent
            deployedAddress = address(new OutcomeAssertions());
        }
    }
}

