// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title ZkApiVault
 * @notice Privacy-preserving credit escrow vault for metered API usage (§5.14, Phase 1).
 * Supports public deposits, cooperative mutual close settlements with operator signatures,
 * and unilateral escape withdrawals if the zkAPI operator becomes unreachable or hostile.
 */
contract ZkApiVault {
    struct EscapeRequest {
        address payable recipient;
        uint256 amount;
        uint256 unlockBlock;
        bool finalized;
    }

    address public immutable operator;
    uint256 public immutable escapeCooldownBlocks;

    bytes32[] public commitments;
    mapping(bytes32 => uint256) public depositAmounts;
    mapping(bytes32 => bool) public nullifiersSpent;
    mapping(bytes32 => EscapeRequest) public escapeRequests;
    mapping(uint256 => bool) public usedNonces;

    event Deposit(bytes32 indexed commitment, uint32 indexed leafIndex, uint256 amount, address indexed sender);
    event MutualClose(bytes32 indexed nullifier, address indexed recipient, uint256 userAmount, uint256 operatorAmount);
    event EscapeInitiated(bytes32 indexed nullifier, address indexed recipient, uint256 amount, uint256 unlockBlock);
    event EscapeFinalized(bytes32 indexed nullifier, address indexed recipient, uint256 amount);
    event EscapeChallenged(bytes32 indexed nullifier, string reason);

    constructor(address _operator, uint256 _escapeCooldownBlocks) {
        require(_operator != address(0), "INVALID_OPERATOR");
        operator = _operator;
        escapeCooldownBlocks = _escapeCooldownBlocks;
    }

    receive() external payable {}

    /**
     * @notice Deposit native ETH into the vault. Generates a commitment leaf index.
     * @param commitment The cryptographic commitment Poseidon(secret, nullifierSecret, amount).
     */
    function deposit(bytes32 commitment) external payable returns (uint32 leafIndex) {
        require(msg.value > 0, "DEPOSIT_ZERO");
        require(depositAmounts[commitment] == 0, "COMMITMENT_ALREADY_EXISTS");

        leafIndex = uint32(commitments.length);
        commitments.push(commitment);
        depositAmounts[commitment] = msg.value;

        emit Deposit(commitment, leafIndex, msg.value, msg.sender);
    }

    /**
     * @notice Cooperative mutual settlement between user and operator.
     * Reconciles unused note balance to user and spent credits to operator.
     */
    function mutualClose(
        bytes32 nullifier,
        address payable recipient,
        uint256 userAmount,
        uint256 operatorAmount,
        uint256 nonce,
        bytes calldata operatorSig
    ) external {
        require(!nullifiersSpent[nullifier], "NULLIFIER_ALREADY_SPENT");
        require(!usedNonces[nonce], "NONCE_REPLAY");
        require(recipient != address(0), "INVALID_RECIPIENT");
        require(address(this).balance >= userAmount + operatorAmount, "INSUFFICIENT_VAULT_BALANCE");

        // Verify operator EIP-191 signature
        bytes32 msgHash = keccak256(
            abi.encodePacked(
                "\x19Ethereum Signed Message:\n32",
                keccak256(abi.encodePacked(nullifier, recipient, userAmount, operatorAmount, nonce, address(this)))
            )
        );

        address recovered = recoverSigner(msgHash, operatorSig);
        require(recovered == operator, "INVALID_OPERATOR_SIGNATURE");

        nullifiersSpent[nullifier] = true;
        usedNonces[nonce] = true;

        if (userAmount > 0) {
            (bool userSent, ) = recipient.call{value: userAmount}("");
            require(userSent, "USER_TRANSFER_FAILED");
        }

        if (operatorAmount > 0) {
            (bool opSent, ) = payable(operator).call{value: operatorAmount}("");
            require(opSent, "OPERATOR_TRANSFER_FAILED");
        }

        emit MutualClose(nullifier, recipient, userAmount, operatorAmount);
    }

    /**
     * @notice Unilateral escape withdrawal if the zkAPI operator disappears or refuses to co-sign.
     */
    function initiateEscapeWithdrawal(
        bytes32 nullifier,
        address payable recipient,
        uint256 amount,
        bytes calldata /* proof */
    ) external {
        require(!nullifiersSpent[nullifier], "NULLIFIER_ALREADY_SPENT");
        require(recipient != address(0), "INVALID_RECIPIENT");
        require(escapeRequests[nullifier].unlockBlock == 0, "ESCAPE_ALREADY_INITIATED");
        require(address(this).balance >= amount, "INSUFFICIENT_VAULT_BALANCE");

        uint256 unlockBlock = block.number + escapeCooldownBlocks;
        escapeRequests[nullifier] = EscapeRequest({
            recipient: recipient,
            amount: amount,
            unlockBlock: unlockBlock,
            finalized: false
        });

        emit EscapeInitiated(nullifier, recipient, amount, unlockBlock);
    }

    /**
     * @notice Finalizes an escape withdrawal after the timelock expires.
     */
    function finalizeEscapeWithdrawal(bytes32 nullifier) external {
        EscapeRequest storage req = escapeRequests[nullifier];
        require(req.unlockBlock > 0, "NO_ESCAPE_REQUEST");
        require(!req.finalized, "ESCAPE_ALREADY_FINALIZED");
        require(!nullifiersSpent[nullifier], "NULLIFIER_ALREADY_SPENT");
        require(block.number >= req.unlockBlock, "TIMELOCK_ACTIVE");

        req.finalized = true;
        nullifiersSpent[nullifier] = true;

        (bool sent, ) = req.recipient.call{value: req.amount}("");
        require(sent, "ESCAPE_TRANSFER_FAILED");

        emit EscapeFinalized(nullifier, req.recipient, req.amount);
    }

    /**
     * @notice Operator challenge mechanism against fraudulent escape requests before unlockBlock.
     */
    function challengeEscapeWithdrawal(bytes32 nullifier, string calldata reason) external {
        require(msg.sender == operator, "CALLER_NOT_OPERATOR");
        EscapeRequest storage req = escapeRequests[nullifier];
        require(req.unlockBlock > 0 && !req.finalized, "NO_ACTIVE_ESCAPE");
        require(block.number < req.unlockBlock, "TIMELOCK_EXPIRED");

        delete escapeRequests[nullifier];
        emit EscapeChallenged(nullifier, reason);
    }

    function isNullifierSpent(bytes32 nullifier) external view returns (bool) {
        return nullifiersSpent[nullifier];
    }

    function commitmentCount() external view returns (uint32) {
        return uint32(commitments.length);
    }

    function getCommitment(uint32 index) external view returns (bytes32) {
        require(index < commitments.length, "INDEX_OUT_OF_BOUNDS");
        return commitments[index];
    }

    function recoverSigner(bytes32 hash, bytes calldata sig) internal pure returns (address) {
        require(sig.length == 65, "INVALID_SIG_LENGTH");
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v < 27) v += 27;
        require(v == 27 || v == 28, "INVALID_SIG_V");
        return ecrecover(hash, v, r, s);
    }
}

