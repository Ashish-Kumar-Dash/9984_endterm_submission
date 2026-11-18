pragma circom 2.0.0;

include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/comparators.circom";

template PolicyAuth() {
    // === Private witness inputs ===
    signal input secret;
    signal input recipient;
    signal input amount;
    signal input nonce;

    // === Public inputs ===
    signal input commitment;
    signal input nullifier;
    signal input policyMax;

    // --- Constraint 1: commitment = Poseidon(secret, recipient, amount, nonce) ---
    component commitHasher = Poseidon(4);
    commitHasher.inputs[0] <== secret;
    commitHasher.inputs[1] <== recipient;
    commitHasher.inputs[2] <== amount;
    commitHasher.inputs[3] <== nonce;
    commitment === commitHasher.out;

    // --- Constraint 2: nullifier = Poseidon(secret, nonce) ---
    component nullHasher = Poseidon(2);
    nullHasher.inputs[0] <== secret;
    nullHasher.inputs[1] <== nonce;
    nullifier === nullHasher.out;

    // --- Constraint 3: amount <= policyMax (128-bit safe range for wei amounts) ---
    component lte = LessEqThan(128);
    lte.in[0] <== amount;
    lte.in[1] <== policyMax;
    lte.out === 1;
}

component main { public [commitment, nullifier, policyMax] } = PolicyAuth();
