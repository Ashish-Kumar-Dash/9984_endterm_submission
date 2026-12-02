// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title TestBatchExecutor
 * @notice Anvil only. The code an Anvil test account delegates to (EIP-7702) so it can run the access layer's
 *         [assertPre, action, assertPost] batch as one transaction, the way a MetaMask smart account does on Sepolia.
 *         Same entry point as ERC-7579 batch mode: execute(mode, abi.encode(Execution[])). Only the account itself may
 *         call it, and any failing call reverts the whole batch.
 */
contract TestBatchExecutor {
    struct Execution {
        address target;
        uint256 value;
        bytes callData;
    }

    error OnlySelf();
    error UnsupportedMode(bytes32 mode);

    bytes1 constant CALLTYPE_BATCH = 0x01;

    function execute(bytes32 mode, bytes calldata executionCalldata) external payable {
        if (msg.sender != address(this)) revert OnlySelf();
        if (mode[0] != CALLTYPE_BATCH) revert UnsupportedMode(mode);
        Execution[] memory calls = abi.decode(executionCalldata, (Execution[]));
        for (uint256 i = 0; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].callData);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    receive() external payable {}
}
