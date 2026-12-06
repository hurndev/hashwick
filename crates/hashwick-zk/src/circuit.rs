//! Generic 3-block SHA-256 circuit for Hashwick's `pi_wrap` relation:
//!   1. `out1 = SHA256(t)`                        (must equal public `h_t`)
//!   2. `mask = SHA256("hashwick:wrap:v1" || t)`
//!   3. `k_master = e XOR mask`
//!   4. `out2 = SHA256(k_master)`                 (must equal public `h_master`)
//!
//! Written once over [`CircuitOps`] so plaintext, KKW preprocessing, prover online,
//! and verifier online are guaranteed to execute the exact same gate sequence.

use hashwick_crypto::WRAP_DOMAIN;

pub const SHA256_IV: [u32; 8] = [
    0x6a09_e667,
    0xbb67_ae85,
    0x3c6e_f372,
    0xa54f_f53a,
    0x510e_527f,
    0x9b05_688c,
    0x1f83_d9ab,
    0x5be0_cd19,
];

pub const SHA256_K: [u32; 64] = [
    0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4, 0xab1c_5ed5,
    0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe, 0x9bdc_06a7, 0xc19b_f174,
    0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f, 0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da,
    0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7, 0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967,
    0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc, 0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85,
    0xa2bf_e8a1, 0xa81a_664b, 0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070,
    0x19a4_c116, 0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
    0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7, 0xc671_78f2,
];

/// Exact number of 32-bit word-level AND calls in [`eval_pi_wrap`].
/// Each SHA-256 block performs:
/// - 144 message-schedule additions (1 word-AND slot each via 31-bit ripple carry)
/// - 64 rounds × (Ch: 1 + Maj: 1 + 7 additions: 7) = 576 word-AND slots
/// - 8 final feed-forward additions = 8 word-AND slots
/// Total per SHA-256 block = 728 word-AND slots.
/// Across 3 SHA-256 blocks = 2,184 word-AND slots (= 2,184 × 4 bytes = 8,736 bytes per tape).
pub const NUM_WORD_ANDS: usize = 3 * (144 + 64 * 9 + 8);

/// Exact number of 32-bit word-level AND calls in [`eval_pi_sample`] (2 SHA-256 blocks = 1,456).
pub const NUM_SAMPLE_WORD_ANDS: usize = 2 * (144 + 64 * 9 + 8);

/// Generic boolean operations on 32-bit words for the `pi_wrap` circuit.
pub trait CircuitOps {
    type Word: Copy;

    fn constant(&mut self, val: u32) -> Self::Word;
    fn xor(&mut self, a: Self::Word, b: Self::Word) -> Self::Word;
    fn xor_const(&mut self, a: Self::Word, c: u32) -> Self::Word;
    fn rotr(&mut self, a: Self::Word, n: u32) -> Self::Word;
    fn shr(&mut self, a: Self::Word, n: u32) -> Self::Word;

    /// Parallel 32-bit bitwise AND (`a & b`). Consumes 1 word-AND slot (32 bits).
    fn and_word(&mut self, a: Self::Word, b: Self::Word) -> Self::Word;

    /// 32-bit modular addition (`a.wrapping_add(b)`) using a ripple-carry adder
    /// (`c_{k+1} = a_k ^ ((a_k ^ b_k) & (a_k ^ c_k))`), consuming 1 packed word-AND slot (bits 0..30).
    fn add_word(&mut self, a: Self::Word, b: Self::Word) -> Self::Word;
}

/// Evaluate 1-block SHA-256 compression over 16 already-padded message words `m[0..16]`.
pub fn sha256_one_block<O: CircuitOps>(ops: &mut O, m: &[O::Word; 16]) -> [O::Word; 8] {
    let mut w = [m[0]; 64];
    w[..16].copy_from_slice(m);

    for i in 16..64 {
        // sigma0(x) = ROTR(7) ^ ROTR(18) ^ SHR(3)
        let r7 = ops.rotr(w[i - 15], 7);
        let r18 = ops.rotr(w[i - 15], 18);
        let s3 = ops.shr(w[i - 15], 3);
        let tmp0 = ops.xor(r7, r18);
        let s0 = ops.xor(tmp0, s3);

        // sigma1(x) = ROTR(17) ^ ROTR(19) ^ SHR(10)
        let r17 = ops.rotr(w[i - 2], 17);
        let r19 = ops.rotr(w[i - 2], 19);
        let s10 = ops.shr(w[i - 2], 10);
        let tmp1 = ops.xor(r17, r19);
        let s1 = ops.xor(tmp1, s10);

        let a1 = ops.add_word(w[i - 16], s0);
        let a2 = ops.add_word(a1, w[i - 7]);
        w[i] = ops.add_word(a2, s1);
    }

    let mut a = ops.constant(SHA256_IV[0]);
    let mut b = ops.constant(SHA256_IV[1]);
    let mut c = ops.constant(SHA256_IV[2]);
    let mut d = ops.constant(SHA256_IV[3]);
    let mut e = ops.constant(SHA256_IV[4]);
    let mut f = ops.constant(SHA256_IV[5]);
    let mut g = ops.constant(SHA256_IV[6]);
    let mut h = ops.constant(SHA256_IV[7]);

    for i in 0..64 {
        // Sigma1(e) = ROTR(6) ^ ROTR(11) ^ ROTR(25)
        let e6 = ops.rotr(e, 6);
        let e11 = ops.rotr(e, 11);
        let e25 = ops.rotr(e, 25);
        let t_e = ops.xor(e6, e11);
        let big_s1 = ops.xor(t_e, e25);

        // Ch(e, f, g) = g ^ (e & (f ^ g))
        let fg = ops.xor(f, g);
        let e_fg = ops.and_word(e, fg);
        let ch = ops.xor(g, e_fg);

        let k_word = ops.constant(SHA256_K[i]);
        let t1_a = ops.add_word(h, big_s1);
        let t1_b = ops.add_word(t1_a, ch);
        let t1_c = ops.add_word(t1_b, k_word);
        let t1 = ops.add_word(t1_c, w[i]);

        // Sigma0(a) = ROTR(2) ^ ROTR(13) ^ ROTR(22)
        let a2 = ops.rotr(a, 2);
        let a13 = ops.rotr(a, 13);
        let a22 = ops.rotr(a, 22);
        let t_a = ops.xor(a2, a13);
        let big_s0 = ops.xor(t_a, a22);

        // Maj(a, b, c) = a ^ ((a ^ b) & (a ^ c))
        let ab = ops.xor(a, b);
        let ac = ops.xor(a, c);
        let ab_ac = ops.and_word(ab, ac);
        let maj = ops.xor(a, ab_ac);

        let t2 = ops.add_word(big_s0, maj);

        h = g;
        g = f;
        f = e;
        e = ops.add_word(d, t1);
        d = c;
        c = b;
        b = a;
        a = ops.add_word(t1, t2);
    }

    let iv = [
        ops.constant(SHA256_IV[0]),
        ops.constant(SHA256_IV[1]),
        ops.constant(SHA256_IV[2]),
        ops.constant(SHA256_IV[3]),
        ops.constant(SHA256_IV[4]),
        ops.constant(SHA256_IV[5]),
        ops.constant(SHA256_IV[6]),
        ops.constant(SHA256_IV[7]),
    ];

    [
        ops.add_word(iv[0], a),
        ops.add_word(iv[1], b),
        ops.add_word(iv[2], c),
        ops.add_word(iv[3], d),
        ops.add_word(iv[4], e),
        ops.add_word(iv[5], f),
        ops.add_word(iv[6], g),
        ops.add_word(iv[7], h),
    ]
}

/// Evaluate the full `pi_wrap` circuit, returning `(out1 = SHA256(t), out2 = SHA256(k_master))`.
pub fn eval_pi_wrap<O: CircuitOps>(
    ops: &mut O,
    t_words: &[O::Word; 8],
    e_words: &[u32; 8],
) -> ([O::Word; 8], [O::Word; 8]) {
    let c0 = ops.constant(0);
    let pad_80 = ops.constant(0x8000_0000);
    let len_256 = ops.constant(256); // 32 bytes = 256 bits
    let len_384 = ops.constant(384); // 48 bytes = 384 bits

    // Block 1: SHA256(t)
    let m1: [O::Word; 16] = [
        t_words[0], t_words[1], t_words[2], t_words[3],
        t_words[4], t_words[5], t_words[6], t_words[7],
        pad_80, c0, c0, c0, c0, c0, c0, len_256,
    ];
    let out1 = sha256_one_block(ops, &m1);

    // Block 2: mask = SHA256("hashwick:wrap:v1" || t)
    let dom = bytes16_to_words(WRAP_DOMAIN);
    let d0 = ops.constant(dom[0]);
    let d1 = ops.constant(dom[1]);
    let d2 = ops.constant(dom[2]);
    let d3 = ops.constant(dom[3]);
    let m2: [O::Word; 16] = [
        d0, d1, d2, d3,
        t_words[0], t_words[1], t_words[2], t_words[3],
        t_words[4], t_words[5], t_words[6], t_words[7],
        pad_80, c0, c0, len_384,
    ];
    let mask = sha256_one_block(ops, &m2);

    // k_master = e XOR mask
    let k_words: [O::Word; 8] = [
        ops.xor_const(mask[0], e_words[0]),
        ops.xor_const(mask[1], e_words[1]),
        ops.xor_const(mask[2], e_words[2]),
        ops.xor_const(mask[3], e_words[3]),
        ops.xor_const(mask[4], e_words[4]),
        ops.xor_const(mask[5], e_words[5]),
        ops.xor_const(mask[6], e_words[6]),
        ops.xor_const(mask[7], e_words[7]),
    ];

    // Block 3: out2 = SHA256(k_master)
    let m3: [O::Word; 16] = [
        k_words[0], k_words[1], k_words[2], k_words[3],
        k_words[4], k_words[5], k_words[6], k_words[7],
        pad_80, c0, c0, c0, c0, c0, c0, len_256,
    ];
    let out2 = sha256_one_block(ops, &m3);

    (out1, out2)
}

/// Evaluate the 2-block `pi_sample` circuit, returning:
///   - `out1 = SHA256(k_master)`         (must equal public `h_master`)
///   - `out2 = SHA256(tag16 || k_master)` (must equal public `k_item`)
pub fn eval_pi_sample<O: CircuitOps>(
    ops: &mut O,
    k_words: &[O::Word; 8],
    tag16_words: &[u32; 4],
) -> ([O::Word; 8], [O::Word; 8]) {
    let c0 = ops.constant(0);
    let pad_80 = ops.constant(0x8000_0000);
    let len_256 = ops.constant(256); // 32 bytes = 256 bits
    let len_384 = ops.constant(384); // 48 bytes = 384 bits

    // Block 1: out1 = SHA256(k_master)
    let m1: [O::Word; 16] = [
        k_words[0], k_words[1], k_words[2], k_words[3],
        k_words[4], k_words[5], k_words[6], k_words[7],
        pad_80, c0, c0, c0, c0, c0, c0, len_256,
    ];
    let out1 = sha256_one_block(ops, &m1);

    // Block 2: out2 = SHA256(tag16 || k_master)
    let t0 = ops.constant(tag16_words[0]);
    let t1 = ops.constant(tag16_words[1]);
    let t2 = ops.constant(tag16_words[2]);
    let t3 = ops.constant(tag16_words[3]);
    let m2: [O::Word; 16] = [
        t0, t1, t2, t3,
        k_words[0], k_words[1], k_words[2], k_words[3],
        k_words[4], k_words[5], k_words[6], k_words[7],
        pad_80, c0, c0, len_384,
    ];
    let out2 = sha256_one_block(ops, &m2);

    (out1, out2)
}

pub fn bytes16_to_words_pub(b: &[u8; 16]) -> [u32; 4] {
    bytes16_to_words(b)
}

pub fn bytes32_to_words(b: &[u8; 32]) -> [u32; 8] {
    let mut out = [0u32; 8];
    for i in 0..8 {
        out[i] = u32::from_be_bytes(b[i * 4..(i + 1) * 4].try_into().unwrap());
    }
    out
}

pub fn words_to_bytes32(w: &[u32; 8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    for i in 0..8 {
        out[i * 4..(i + 1) * 4].copy_from_slice(&w[i].to_be_bytes());
    }
    out
}

fn bytes16_to_words(b: &[u8; 16]) -> [u32; 4] {
    let mut out = [0u32; 4];
    for i in 0..4 {
        out[i] = u32::from_be_bytes(b[i * 4..(i + 1) * 4].try_into().unwrap());
    }
    out
}

/// Plaintext evaluator for testing that our circuit matches `sha2::Sha256` bit-for-bit.
pub struct PlainOps {
    pub word_ands: usize,
}

impl CircuitOps for PlainOps {
    type Word = u32;

    fn constant(&mut self, val: u32) -> u32 {
        val
    }
    fn xor(&mut self, a: u32, b: u32) -> u32 {
        a ^ b
    }
    fn xor_const(&mut self, a: u32, c: u32) -> u32 {
        a ^ c
    }
    fn rotr(&mut self, a: u32, n: u32) -> u32 {
        a.rotate_right(n)
    }
    fn shr(&mut self, a: u32, n: u32) -> u32 {
        a >> n
    }
    fn and_word(&mut self, a: u32, b: u32) -> u32 {
        self.word_ands += 1;
        a & b
    }
    fn add_word(&mut self, a: u32, b: u32) -> u32 {
        self.word_ands += 1;
        // Mirror exact ripple-carry formula used in MPC so both paths are 100% identical
        let mut carry: u32 = 0;
        let mut c_bit: u32 = 0;
        for k in 0..31u32 {
            let ak = (a >> k) & 1;
            let bk = (b >> k) & 1;
            let next_c = ak ^ ((ak ^ bk) & (ak ^ c_bit));
            carry |= next_c << (k + 1);
            c_bit = next_c;
        }
        a ^ b ^ carry
    }
}
