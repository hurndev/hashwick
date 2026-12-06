//! KKW (Picnic3-style) N-party MPC-in-the-Head post-quantum zero-knowledge proof for `pi_wrap`.
//!
//! Parameters:
//!   - `N = 16` MPC parties per execution
//!   - `M = 250` total preprocessing executions
//!   - `TAU = 36` online executions opened per proof
//!
//! Soundness error: `max_{0 <= k <= TAU} (C(TAU, k) / C(M, k)) * (1/N)^(TAU - k) < 2^-128.1`
//! Security assumptions: SHA-256 (random oracle) + ChaCha20 (PRG) — 100% hash/symmetric PQ, zero trusted setup.

use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::circuit::{
    bytes16_to_words_pub, bytes32_to_words, eval_pi_sample, eval_pi_wrap, CircuitOps,
    NUM_SAMPLE_WORD_ANDS, NUM_WORD_ANDS,
};
use crate::prg::TapePrg;

pub const N_PARTIES: usize = 16;
pub const M_ROUNDS: usize = 250;
pub const TAU_ONLINE: usize = 36;
pub const PROOF_VERSION: u8 = 1;

#[derive(Debug, Error)]
pub enum ZkError {
    #[error("witness does not satisfy statement (SHA256(t) != h_t or SHA256(k_master) != h_master)")]
    InvalidWitness,
    #[error("malformed proof encoding: {0}")]
    MalformedProof(String),
}

/// Public statement proved by `pi_wrap`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WrapStatement {
    pub h_t: [u8; 32],
    pub h_master: [u8; 32],
    pub e: [u8; 32],
}

/// Public statement proved by `pi_sample` (2-block provable sample derivation):
///   1. `SHA256(k_master) == h_master`
///   2. `SHA256(tag16 || k_master) == k_item`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SampleStatement {
    pub h_master: [u8; 32],
    pub tag16: [u8; 16],
    pub k_item: [u8; 32],
}

/// Complete non-interactive post-quantum proof `pi_sample` (same compact KKW wire format with 2-block tapes).
pub type SampleProof = WrapProof;

/// Single opened online execution in [`WrapProof`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnlineRoundProof {
    /// Seeds for the `N - 1 = 15` opened parties (in ascending party order, skipping `missing_party`).
    pub opened_seeds: Vec<[u8; 16]>,
    /// Preprocessing commitment `C[e][missing_party]` for the hidden party.
    pub missing_commitment: [u8; 32],
    /// Masked witness `t_hat = t XOR lambda_t` (8 big-endian words).
    pub t_hat: [u32; 8],
    /// Correction tape `aux` for party `N - 1` (present iff `missing_party != N - 1`).
    pub aux: Option<Vec<u8>>,
    /// Hidden party's broadcast AND-gate outputs `s[missing_party]` (`NUM_WORD_ANDS * 4` bytes).
    pub missing_broadcast: Vec<u8>,
}

/// Complete non-interactive post-quantum proof `pi_wrap`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WrapProof {
    pub version: u8,
    pub salt: [u8; 32],
    pub h1: [u8; 32],
    pub h2: [u8; 32],
    /// Round seeds for the `M - TAU = 214` preprocessing-checked rounds (in ascending round order).
    pub checked_round_seeds: Vec<[u8; 16]>,
    /// Opened proofs for the `TAU = 36` online rounds (in ascending round order).
    pub online_rounds: Vec<OnlineRoundProof>,
}

impl WrapProof {
    /// Compact binary serialization (~600 KB) for fast HTTP / WASM transport.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(630_000);
        out.push(self.version);
        out.extend_from_slice(&self.salt);
        out.extend_from_slice(&self.h1);
        out.extend_from_slice(&self.h2);
        for rs in &self.checked_round_seeds {
            out.extend_from_slice(rs);
        }
        for r in &self.online_rounds {
            for s in &r.opened_seeds {
                out.extend_from_slice(s);
            }
            out.extend_from_slice(&r.missing_commitment);
            for w in &r.t_hat {
                out.extend_from_slice(&w.to_be_bytes());
            }
            match &r.aux {
                Some(aux) => {
                    out.push(1);
                    out.extend_from_slice(aux);
                }
                None => out.push(0),
            }
            out.extend_from_slice(&r.missing_broadcast);
        }
        out
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, ZkError> {
        Self::from_bytes_with_ands(bytes, NUM_WORD_ANDS)
    }

    pub fn from_sample_bytes(bytes: &[u8]) -> Result<Self, ZkError> {
        Self::from_bytes_with_ands(bytes, NUM_SAMPLE_WORD_ANDS)
    }

    fn from_bytes_with_ands(bytes: &[u8], num_word_ands: usize) -> Result<Self, ZkError> {
        let mut pos = 0usize;
        let take = |pos: &mut usize, n: usize| -> Result<&[u8], ZkError> {
            if *pos + n > bytes.len() {
                return Err(ZkError::MalformedProof("unexpected EOF".into()));
            }
            let s = &bytes[*pos..*pos + n];
            *pos += n;
            Ok(s)
        };

        let version = take(&mut pos, 1)?[0];
        if version != PROOF_VERSION {
            return Err(ZkError::MalformedProof(format!("unsupported version {version}")));
        }
        let salt: [u8; 32] = take(&mut pos, 32)?.try_into().unwrap();
        let h1: [u8; 32] = take(&mut pos, 32)?.try_into().unwrap();
        let h2: [u8; 32] = take(&mut pos, 32)?.try_into().unwrap();

        let n_checked = M_ROUNDS - TAU_ONLINE;
        let mut checked_round_seeds = Vec::with_capacity(n_checked);
        for _ in 0..n_checked {
            checked_round_seeds.push(take(&mut pos, 16)?.try_into().unwrap());
        }

        let tape_bytes = num_word_ands * 4;
        let mut online_rounds = Vec::with_capacity(TAU_ONLINE);
        for _ in 0..TAU_ONLINE {
            let mut opened_seeds = Vec::with_capacity(N_PARTIES - 1);
            for _ in 0..(N_PARTIES - 1) {
                opened_seeds.push(take(&mut pos, 16)?.try_into().unwrap());
            }
            let missing_commitment: [u8; 32] = take(&mut pos, 32)?.try_into().unwrap();
            let mut t_hat = [0u32; 8];
            for w in &mut t_hat {
                *w = u32::from_be_bytes(take(&mut pos, 4)?.try_into().unwrap());
            }
            let has_aux = take(&mut pos, 1)?[0];
            let aux = match has_aux {
                0 => None,
                1 => Some(take(&mut pos, tape_bytes)?.to_vec()),
                _ => return Err(ZkError::MalformedProof("invalid aux flag".into())),
            };
            let missing_broadcast = take(&mut pos, tape_bytes)?.to_vec();
            online_rounds.push(OnlineRoundProof {
                opened_seeds,
                missing_commitment,
                t_hat,
                aux,
                missing_broadcast,
            });
        }

        if pos != bytes.len() {
            return Err(ZkError::MalformedProof("trailing bytes".into()));
        }

        Ok(Self {
            version,
            salt,
            h1,
            h2,
            checked_round_seeds,
            online_rounds,
        })
    }
}

// -----------------------------------------------------------------------------
// Helper functions for seeds, commitments, and Fiat-Shamir challenges
// -----------------------------------------------------------------------------

fn derive_party_seeds(salt: &[u8; 32], round: u16, round_seed: &[u8; 16]) -> [[u8; 16]; N_PARTIES] {
    let mut seeds = [[0u8; 16]; N_PARTIES];
    for p in 0..N_PARTIES {
        let mut h = Sha256::new();
        h.update(b"hashwick:zk:pseed:v1");
        h.update(salt);
        h.update(round.to_be_bytes());
        h.update([p as u8]);
        h.update(round_seed);
        let d = h.finalize();
        seeds[p].copy_from_slice(&d[..16]);
    }
    seeds
}

fn commit_party(salt: &[u8; 32], round: u16, party: u8, seed: &[u8; 16], aux: Option<&[u8]>) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"hashwick:zk:com:v1");
    h.update(salt);
    h.update(round.to_be_bytes());
    h.update([party]);
    h.update(seed);
    if let Some(a) = aux {
        h.update(a);
    }
    h.finalize().into()
}

fn hash_party_messages(
    salt: &[u8; 32],
    round: u16,
    party: u8,
    broadcast: &[u32],
    out1_lam: &[u32; 8],
    out2_lam: &[u32; 8],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"hashwick:zk:msg:v1");
    h.update(salt);
    h.update(round.to_be_bytes());
    h.update([party]);
    for w in broadcast {
        h.update(w.to_le_bytes());
    }
    for w in out1_lam {
        h.update(w.to_be_bytes());
    }
    for w in out2_lam {
        h.update(w.to_be_bytes());
    }
    h.finalize().into()
}

fn compute_h1(
    salt: &[u8; 32],
    stmt: &WrapStatement,
    commitments: &[[[u8; 32]; N_PARTIES]],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"hashwick:zk:ch1:v1");
    h.update(salt);
    h.update(stmt.h_t);
    h.update(stmt.h_master);
    h.update(stmt.e);
    for round_coms in commitments {
        for c in round_coms {
            h.update(c);
        }
    }
    h.finalize().into()
}

/// Deterministically select `TAU_ONLINE` distinct sorted round indices in `0..M_ROUNDS` from `h1`.
fn select_online_rounds(h1: &[u8; 32]) -> [usize; TAU_ONLINE] {
    let mut chosen = [false; M_ROUNDS];
    let mut list = [0usize; TAU_ONLINE];
    let mut count = 0usize;
    let mut ctr = 0u32;
    while count < TAU_ONLINE {
        let mut h = Sha256::new();
        h.update(b"hashwick:zk:sel:v1");
        h.update(h1);
        h.update(ctr.to_be_bytes());
        ctr += 1;
        let digest = h.finalize();
        for chunk in digest.chunks_exact(2) {
            let v = u16::from_be_bytes([chunk[0], chunk[1]]) as usize;
            // Rejection sampling to avoid modulo bias (65536 - (65536 % 250) = 65500)
            if v >= 65500 {
                continue;
            }
            let idx = v % M_ROUNDS;
            if !chosen[idx] {
                chosen[idx] = true;
                list[count] = idx;
                count += 1;
                if count == TAU_ONLINE {
                    break;
                }
            }
        }
    }
    list.sort_unstable();
    list
}

fn compute_h2(
    h1: &[u8; 32],
    t_hats: &[[u32; 8]; TAU_ONLINE],
    msg_hashes: &[[[u8; 32]; N_PARTIES]; TAU_ONLINE],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"hashwick:zk:ch2:v1");
    h.update(h1);
    for i in 0..TAU_ONLINE {
        for w in &t_hats[i] {
            h.update(w.to_be_bytes());
        }
        for mh in &msg_hashes[i] {
            h.update(mh);
        }
    }
    h.finalize().into()
}

/// Deterministically select one hidden party in `0..N_PARTIES` per online round from `h2`.
fn select_missing_parties(h2: &[u8; 32]) -> [usize; TAU_ONLINE] {
    let mut out = [0usize; TAU_ONLINE];
    let mut idx = 0usize;
    let mut ctr = 0u32;
    while idx < TAU_ONLINE {
        let mut h = Sha256::new();
        h.update(b"hashwick:zk:miss:v1");
        h.update(h2);
        h.update(ctr.to_be_bytes());
        ctr += 1;
        let d = h.finalize();
        for &byte in d.iter() {
            if idx < TAU_ONLINE {
                out[idx] = (byte & 0x0f) as usize; // N_PARTIES = 16 -> exact nibble!
                idx += 1;
            }
            if idx < TAU_ONLINE {
                out[idx] = ((byte >> 4) & 0x0f) as usize;
                idx += 1;
            }
        }
    }
    out
}

fn words_to_le_bytes(words: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(words.len() * 4);
    for w in words {
        out.extend_from_slice(&w.to_le_bytes());
    }
    out
}

fn le_bytes_to_words(bytes: &[u8]) -> Vec<u32> {
    bytes
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

// -----------------------------------------------------------------------------
// Circuit evaluators: Preprocessing, Prover Online, Verifier Online
// -----------------------------------------------------------------------------

/// Preprocessing circuit evaluator: operates purely on total mask words `lambda` (no witness!),
/// computing party `N-1`'s correction tape `aux` of length `NUM_WORD_ANDS`.
struct PrepOps {
    /// Total witness mask `XOR_{p} lambda_t[p]` (not needed directly beyond initial wires)
    prgs: [TapePrg; N_PARTIES],
    aux: Vec<u32>,
}

impl PrepOps {
    fn new(salt: &[u8; 32], round: u16, seeds: &[[u8; 16]; N_PARTIES]) -> (Self, [u32; 8]) {
        let mut prgs = core::array::from_fn(|p| TapePrg::new(salt, round, p as u8, &seeds[p]));
        let mut total_t_lam = [0u32; 8];
        for prg in prgs.iter_mut() {
            for slot in &mut total_t_lam {
                *slot ^= prg.next_u32();
            }
        }
        (
            Self {
                prgs,
                aux: Vec::with_capacity(NUM_WORD_ANDS),
            },
            total_t_lam,
        )
    }
}

impl CircuitOps for PrepOps {
    type Word = u32; // total mask `lambda` across all N parties

    fn constant(&mut self, _val: u32) -> u32 {
        0
    }
    fn xor(&mut self, a: u32, b: u32) -> u32 {
        a ^ b
    }
    fn xor_const(&mut self, a: u32, _c: u32) -> u32 {
        a
    }
    fn rotr(&mut self, a: u32, n: u32) -> u32 {
        a.rotate_right(n)
    }
    fn shr(&mut self, a: u32, n: u32) -> u32 {
        a >> n
    }

    fn and_word(&mut self, lam_u: u32, lam_v: u32) -> u32 {
        let mut lam_w = 0u32;
        let mut gamma_sum = 0u32;
        for p in 0..(N_PARTIES - 1) {
            lam_w ^= self.prgs[p].next_u32();
            gamma_sum ^= self.prgs[p].next_u32();
        }
        lam_w ^= self.prgs[N_PARTIES - 1].next_u32();
        let aux_w = (lam_u & lam_v) ^ lam_w ^ gamma_sum;
        self.aux.push(aux_w);
        lam_w
    }

    fn add_word(&mut self, lam_a: u32, lam_b: u32) -> u32 {
        // 31-bit ripple carry packed into ONE 32-bit word-AND slot!
        // Bit k (0..30) of lam_w stores lambda_{c_{k+1}} (shifted to bit k+1 in carry mask).
        let mut lam_c_packed = 0u32;
        let mut gamma_sum = 0u32;
        for p in 0..(N_PARTIES - 1) {
            lam_c_packed ^= self.prgs[p].next_u32();
            gamma_sum ^= self.prgs[p].next_u32();
        }
        lam_c_packed ^= self.prgs[N_PARTIES - 1].next_u32();
        // Keep bits 0..30 (31 carries: bit k is mask for carry into bit k+1)
        lam_c_packed &= 0x7fff_ffff;

        // Carry mask into bit k is bit (k-1) of lam_c_packed (0 for k=0)
        let lam_carry = lam_c_packed << 1;
        // For each bit k in 0..30:
        //   c_{k+1} = a_k ^ ((a_k ^ b_k) & (a_k ^ c_k))
        // So the nonlinear AND inputs at bit k are:
        //   u_k = a_k ^ b_k  -> lam_u = lam_a ^ lam_b
        //   v_k = a_k ^ c_k  -> lam_v = lam_a ^ lam_carry
        // And output of the AND is z_k = c_{k+1} ^ a_k -> lam_z = lam_c_packed ^ lam_a
        let lam_u = (lam_a ^ lam_b) & 0x7fff_ffff;
        let lam_v = (lam_a ^ lam_carry) & 0x7fff_ffff;
        let lam_z = (lam_c_packed ^ lam_a) & 0x7fff_ffff;
        let aux_w = ((lam_u & lam_v) ^ lam_z ^ gamma_sum) & 0x7fff_ffff;
        self.aux.push(aux_w);

        lam_a ^ lam_b ^ lam_carry
    }
}

/// Wire state in online MPC execution across all `N_PARTIES`.
#[derive(Clone, Copy)]
struct OnlineWord {
    hat: u32,
    lam: [u32; N_PARTIES],
}

/// Prover's online evaluator: simulates all `N_PARTIES` and records each party's broadcast vector `s[p]`.
struct ProverOnlineOps<'a> {
    prgs: [TapePrg; N_PARTIES],
    aux: &'a [u32],
    gate_idx: usize,
    broadcasts: Vec<Vec<u32>>,
}

impl<'a> ProverOnlineOps<'a> {
    fn new(
        salt: &[u8; 32],
        round: u16,
        seeds: &[[u8; 16]; N_PARTIES],
        aux: &'a [u32],
        t_words: &[u32; 8],
    ) -> (Self, [OnlineWord; 8], [u32; 8]) {
        let mut prgs = core::array::from_fn(|p| TapePrg::new(salt, round, p as u8, &seeds[p]));
        let mut t_lam_all = [[0u32; N_PARTIES]; 8];
        let mut t_hat = *t_words;
        for p in 0..N_PARTIES {
            for w in 0..8 {
                let r = prgs[p].next_u32();
                t_lam_all[w][p] = r;
                t_hat[w] ^= r;
            }
        }
        let t_online = core::array::from_fn(|w| OnlineWord {
            hat: t_hat[w],
            lam: t_lam_all[w],
        });
        let broadcasts = (0..N_PARTIES)
            .map(|_| Vec::with_capacity(NUM_WORD_ANDS))
            .collect();
        (
            Self {
                prgs,
                aux,
                gate_idx: 0,
                broadcasts,
            },
            t_online,
            t_hat,
        )
    }
}

impl<'a> CircuitOps for ProverOnlineOps<'a> {
    type Word = OnlineWord;

    fn constant(&mut self, val: u32) -> OnlineWord {
        OnlineWord {
            hat: val,
            lam: [0u32; N_PARTIES],
        }
    }
    fn xor(&mut self, a: OnlineWord, b: OnlineWord) -> OnlineWord {
        OnlineWord {
            hat: a.hat ^ b.hat,
            lam: core::array::from_fn(|p| a.lam[p] ^ b.lam[p]),
        }
    }
    fn xor_const(&mut self, a: OnlineWord, c: u32) -> OnlineWord {
        OnlineWord {
            hat: a.hat ^ c,
            lam: a.lam,
        }
    }
    fn rotr(&mut self, a: OnlineWord, n: u32) -> OnlineWord {
        OnlineWord {
            hat: a.hat.rotate_right(n),
            lam: core::array::from_fn(|p| a.lam[p].rotate_right(n)),
        }
    }
    fn shr(&mut self, a: OnlineWord, n: u32) -> OnlineWord {
        OnlineWord {
            hat: a.hat >> n,
            lam: core::array::from_fn(|p| a.lam[p] >> n),
        }
    }

    fn and_word(&mut self, u: OnlineWord, v: OnlineWord) -> OnlineWord {
        let g = self.gate_idx;
        self.gate_idx += 1;

        let mut lam_w = [0u32; N_PARTIES];
        let mut w_hat = u.hat & v.hat;
        for p in 0..(N_PARTIES - 1) {
            lam_w[p] = self.prgs[p].next_u32();
            let gamma_p = self.prgs[p].next_u32();
            let s_p = (u.hat & v.lam[p]) ^ (v.hat & u.lam[p]) ^ gamma_p;
            self.broadcasts[p].push(s_p);
            w_hat ^= s_p;
        }
        let last = N_PARTIES - 1;
        lam_w[last] = self.prgs[last].next_u32();
        let gamma_last = self.aux[g];
        let s_last = (u.hat & v.lam[last]) ^ (v.hat & u.lam[last]) ^ gamma_last;
        self.broadcasts[last].push(s_last);
        w_hat ^= s_last;

        OnlineWord {
            hat: w_hat,
            lam: lam_w,
        }
    }

    fn add_word(&mut self, a: OnlineWord, b: OnlineWord) -> OnlineWord {
        let g = self.gate_idx;
        self.gate_idx += 1;

        let mut lam_c_packed = [0u32; N_PARTIES];
        let mut gamma = [0u32; N_PARTIES];
        for p in 0..(N_PARTIES - 1) {
            lam_c_packed[p] = self.prgs[p].next_u32() & 0x7fff_ffff;
            gamma[p] = self.prgs[p].next_u32() & 0x7fff_ffff;
        }
        let last = N_PARTIES - 1;
        lam_c_packed[last] = self.prgs[last].next_u32() & 0x7fff_ffff;
        gamma[last] = self.aux[g] & 0x7fff_ffff;

        let lam_carry: [u32; N_PARTIES] = core::array::from_fn(|p| lam_c_packed[p] << 1);

        // Sequential bit-by-bit ripple carry across k = 0..30:
        // u_k = a_k ^ b_k, v_k = a_k ^ c_k, z_k = u_k & v_k, c_{k+1} = a_k ^ z_k
        let mut carry_hat = 0u32; // bit 0 is 0
        let mut s_all = [0u32; N_PARTIES];

        for k in 0..31u32 {
            let u_hat_k = ((a.hat ^ b.hat) >> k) & 1;
            let v_hat_k = ((a.hat ^ carry_hat) >> k) & 1;
            let mut z_hat_k = u_hat_k & v_hat_k;

            for p in 0..N_PARTIES {
                let u_lam_k = ((a.lam[p] ^ b.lam[p]) >> k) & 1;
                let v_lam_k = ((a.lam[p] ^ lam_carry[p]) >> k) & 1;
                let gam_k = (gamma[p] >> k) & 1;
                let s_pk = (u_hat_k & v_lam_k) ^ (v_hat_k & u_lam_k) ^ gam_k;
                s_all[p] |= s_pk << k;
                z_hat_k ^= s_pk;
            }

            let c_next_hat = ((a.hat >> k) & 1) ^ z_hat_k;
            carry_hat |= c_next_hat << (k + 1);
        }

        for p in 0..N_PARTIES {
            self.broadcasts[p].push(s_all[p]);
        }

        OnlineWord {
            hat: a.hat ^ b.hat ^ carry_hat,
            lam: core::array::from_fn(|p| a.lam[p] ^ b.lam[p] ^ lam_carry[p]),
        }
    }
}

/// Verifier's online evaluator: runs the `N - 1` opened parties and plugs in prover's `missing_broadcast`.
struct VerifierOnlineOps<'a> {
    missing: usize,
    prgs: [Option<TapePrg>; N_PARTIES],
    aux: Option<&'a [u32]>,
    missing_broadcast: &'a [u32],
    gate_idx: usize,
    broadcasts: Vec<Vec<u32>>,
}

impl<'a> VerifierOnlineOps<'a> {
    fn new(
        salt: &[u8; 32],
        round: u16,
        missing: usize,
        opened_seeds: &[[u8; 16]],
        aux: Option<&'a [u32]>,
        missing_broadcast: &'a [u32],
        t_hat: &[u32; 8],
    ) -> (Self, [OnlineWord; 8]) {
        let mut prgs: [Option<TapePrg>; N_PARTIES] = core::array::from_fn(|_| None);
        let mut seed_i = 0usize;
        for p in 0..N_PARTIES {
            if p != missing {
                prgs[p] = Some(TapePrg::new(salt, round, p as u8, &opened_seeds[seed_i]));
                seed_i += 1;
            }
        }
        let mut t_lam_all = [[0u32; N_PARTIES]; 8];
        for p in 0..N_PARTIES {
            if let Some(prg) = prgs[p].as_mut() {
                for w in 0..8 {
                    t_lam_all[w][p] = prg.next_u32();
                }
            }
        }
        let t_online = core::array::from_fn(|w| OnlineWord {
            hat: t_hat[w],
            lam: t_lam_all[w],
        });
        let broadcasts = (0..N_PARTIES)
            .map(|p| {
                if p == missing {
                    Vec::new()
                } else {
                    Vec::with_capacity(NUM_WORD_ANDS)
                }
            })
            .collect();
        (
            Self {
                missing,
                prgs,
                aux,
                missing_broadcast,
                gate_idx: 0,
                broadcasts,
            },
            t_online,
        )
    }
}

impl<'a> CircuitOps for VerifierOnlineOps<'a> {
    type Word = OnlineWord;

    fn constant(&mut self, val: u32) -> OnlineWord {
        OnlineWord {
            hat: val,
            lam: [0u32; N_PARTIES],
        }
    }
    fn xor(&mut self, a: OnlineWord, b: OnlineWord) -> OnlineWord {
        OnlineWord {
            hat: a.hat ^ b.hat,
            lam: core::array::from_fn(|p| a.lam[p] ^ b.lam[p]),
        }
    }
    fn xor_const(&mut self, a: OnlineWord, c: u32) -> OnlineWord {
        OnlineWord {
            hat: a.hat ^ c,
            lam: a.lam,
        }
    }
    fn rotr(&mut self, a: OnlineWord, n: u32) -> OnlineWord {
        OnlineWord {
            hat: a.hat.rotate_right(n),
            lam: core::array::from_fn(|p| a.lam[p].rotate_right(n)),
        }
    }
    fn shr(&mut self, a: OnlineWord, n: u32) -> OnlineWord {
        OnlineWord {
            hat: a.hat >> n,
            lam: core::array::from_fn(|p| a.lam[p] >> n),
        }
    }

    fn and_word(&mut self, u: OnlineWord, v: OnlineWord) -> OnlineWord {
        let g = self.gate_idx;
        self.gate_idx += 1;

        let mut lam_w = [0u32; N_PARTIES];
        let mut w_hat = (u.hat & v.hat) ^ self.missing_broadcast[g];
        let last = N_PARTIES - 1;

        for p in 0..N_PARTIES {
            if p == self.missing {
                continue;
            }
            let prg = self.prgs[p].as_mut().unwrap();
            lam_w[p] = prg.next_u32();
            let gamma_p = if p < last {
                prg.next_u32()
            } else {
                self.aux.unwrap()[g]
            };
            let s_p = (u.hat & v.lam[p]) ^ (v.hat & u.lam[p]) ^ gamma_p;
            self.broadcasts[p].push(s_p);
            w_hat ^= s_p;
        }

        OnlineWord {
            hat: w_hat,
            lam: lam_w,
        }
    }

    fn add_word(&mut self, a: OnlineWord, b: OnlineWord) -> OnlineWord {
        let g = self.gate_idx;
        self.gate_idx += 1;

        let mut lam_c_packed = [0u32; N_PARTIES];
        let mut gamma = [0u32; N_PARTIES];
        let last = N_PARTIES - 1;

        for p in 0..N_PARTIES {
            if p == self.missing {
                continue;
            }
            let prg = self.prgs[p].as_mut().unwrap();
            lam_c_packed[p] = prg.next_u32() & 0x7fff_ffff;
            gamma[p] = if p < last {
                prg.next_u32() & 0x7fff_ffff
            } else {
                self.aux.unwrap()[g] & 0x7fff_ffff
            };
        }

        let lam_carry: [u32; N_PARTIES] = core::array::from_fn(|p| lam_c_packed[p] << 1);
        let s_miss = self.missing_broadcast[g] & 0x7fff_ffff;

        let mut carry_hat = 0u32;
        let mut s_all = [0u32; N_PARTIES];

        for k in 0..31u32 {
            let u_hat_k = ((a.hat ^ b.hat) >> k) & 1;
            let v_hat_k = ((a.hat ^ carry_hat) >> k) & 1;
            let mut z_hat_k = (u_hat_k & v_hat_k) ^ ((s_miss >> k) & 1);

            for p in 0..N_PARTIES {
                if p == self.missing {
                    continue;
                }
                let u_lam_k = ((a.lam[p] ^ b.lam[p]) >> k) & 1;
                let v_lam_k = ((a.lam[p] ^ lam_carry[p]) >> k) & 1;
                let gam_k = (gamma[p] >> k) & 1;
                let s_pk = (u_hat_k & v_lam_k) ^ (v_hat_k & u_lam_k) ^ gam_k;
                s_all[p] |= s_pk << k;
                z_hat_k ^= s_pk;
            }

            let c_next_hat = ((a.hat >> k) & 1) ^ z_hat_k;
            carry_hat |= c_next_hat << (k + 1);
        }

        for p in 0..N_PARTIES {
            if p != self.missing {
                self.broadcasts[p].push(s_all[p]);
            }
        }

        OnlineWord {
            hat: a.hat ^ b.hat ^ carry_hat,
            lam: core::array::from_fn(|p| a.lam[p] ^ b.lam[p] ^ lam_carry[p]),
        }
    }
}

// -----------------------------------------------------------------------------
// Public Prover & Verifier Entry Points
// -----------------------------------------------------------------------------

/// Generate a post-quantum zero-knowledge proof `pi_wrap` attesting that:
/// - `SHA256(t) == stmt.h_t`
/// - `SHA256(stmt.e XOR SHA256("hashwick:wrap:v1" || t)) == stmt.h_master`
pub fn prove_wrap(stmt: &WrapStatement, preimage_t: &[u8; 32]) -> Result<WrapProof, ZkError> {
    // Sanity-check witness before proving
    let check_h_t = hashwick_crypto::sha256(preimage_t);
    if check_h_t != stmt.h_t {
        return Err(ZkError::InvalidWitness);
    }
    if hashwick_crypto::unwrap_master_key(&stmt.e, preimage_t, &stmt.h_master).is_err() {
        return Err(ZkError::InvalidWitness);
    }

    let t_words = bytes32_to_words(preimage_t);
    let e_words = bytes32_to_words(&stmt.e);

    let mut salt = [0u8; 32];
    OsRng.fill_bytes(&mut salt);

    let mut round_seeds = vec![[0u8; 16]; M_ROUNDS];
    for rs in &mut round_seeds {
        OsRng.fill_bytes(rs);
    }

    // Phase 1: Preprocessing for all M rounds
    let mut party_seeds_all = Vec::with_capacity(M_ROUNDS);
    let mut aux_all = Vec::with_capacity(M_ROUNDS);
    let mut commitments = vec![[[0u8; 32]; N_PARTIES]; M_ROUNDS];

    for r in 0..M_ROUNDS {
        let pseeds = derive_party_seeds(&salt, r as u16, &round_seeds[r]);
        let (mut prep, t_lam) = PrepOps::new(&salt, r as u16, &pseeds);
        let _ = eval_pi_wrap(&mut prep, &t_lam, &e_words);
        debug_assert_eq!(prep.aux.len(), NUM_WORD_ANDS);

        let aux_bytes = words_to_le_bytes(&prep.aux);
        for p in 0..(N_PARTIES - 1) {
            commitments[r][p] = commit_party(&salt, r as u16, p as u8, &pseeds[p], None);
        }
        commitments[r][N_PARTIES - 1] = commit_party(
            &salt,
            r as u16,
            (N_PARTIES - 1) as u8,
            &pseeds[N_PARTIES - 1],
            Some(&aux_bytes),
        );

        party_seeds_all.push(pseeds);
        aux_all.push(prep.aux);
    }

    let h1 = compute_h1(&salt, stmt, &commitments);
    let online_set = select_online_rounds(&h1);

    // Phase 2: Online simulation ONLY on the TAU_ONLINE selected rounds
    let mut t_hats = [[0u32; 8]; TAU_ONLINE];
    let mut msg_hashes = [[[0u8; 32]; N_PARTIES]; TAU_ONLINE];
    let mut online_broadcasts: Vec<Vec<Vec<u32>>> = Vec::with_capacity(TAU_ONLINE);

    for (slot, &r) in online_set.iter().enumerate() {
        let (mut ops, t_online, t_hat) =
            ProverOnlineOps::new(&salt, r as u16, &party_seeds_all[r], &aux_all[r], &t_words);
        let (out1, out2) = eval_pi_wrap(&mut ops, &t_online, &e_words);
        t_hats[slot] = t_hat;

        for p in 0..N_PARTIES {
            let out1_lam: [u32; 8] = core::array::from_fn(|i| out1[i].lam[p]);
            let out2_lam: [u32; 8] = core::array::from_fn(|i| out2[i].lam[p]);
            msg_hashes[slot][p] = hash_party_messages(
                &salt,
                r as u16,
                p as u8,
                &ops.broadcasts[p],
                &out1_lam,
                &out2_lam,
            );
        }
        online_broadcasts.push(ops.broadcasts);
    }

    let h2 = compute_h2(&h1, &t_hats, &msg_hashes);
    let missing_parties = select_missing_parties(&h2);

    // Assemble compact proof
    let mut is_online = [false; M_ROUNDS];
    for &r in &online_set {
        is_online[r] = true;
    }

    let mut checked_round_seeds = Vec::with_capacity(M_ROUNDS - TAU_ONLINE);
    for r in 0..M_ROUNDS {
        if !is_online[r] {
            checked_round_seeds.push(round_seeds[r]);
        }
    }

    let mut online_rounds = Vec::with_capacity(TAU_ONLINE);
    for (slot, &r) in online_set.iter().enumerate() {
        let miss = missing_parties[slot];
        let mut opened_seeds = Vec::with_capacity(N_PARTIES - 1);
        for p in 0..N_PARTIES {
            if p != miss {
                opened_seeds.push(party_seeds_all[r][p]);
            }
        }
        let aux = if miss != N_PARTIES - 1 {
            Some(words_to_le_bytes(&aux_all[r]))
        } else {
            None
        };
        let missing_broadcast = words_to_le_bytes(&online_broadcasts[slot][miss]);
        online_rounds.push(OnlineRoundProof {
            opened_seeds,
            missing_commitment: commitments[r][miss],
            t_hat: t_hats[slot],
            aux,
            missing_broadcast,
        });
    }

    Ok(WrapProof {
        version: PROOF_VERSION,
        salt,
        h1,
        h2,
        checked_round_seeds,
        online_rounds,
    })
}

/// Verify a post-quantum zero-knowledge proof `pi_wrap` against public `(h_t, h_master, e)`.
pub fn verify_wrap(stmt: &WrapStatement, proof: &WrapProof) -> bool {
    if proof.version != PROOF_VERSION
        || proof.checked_round_seeds.len() != M_ROUNDS - TAU_ONLINE
        || proof.online_rounds.len() != TAU_ONLINE
    {
        return false;
    }

    let online_set = select_online_rounds(&proof.h1);
    let missing_parties = select_missing_parties(&proof.h2);

    let mut is_online = [false; M_ROUNDS];
    for &r in &online_set {
        is_online[r] = true;
    }

    let e_words = bytes32_to_words(&stmt.e);
    let h_t_words = bytes32_to_words(&stmt.h_t);
    let h_master_words = bytes32_to_words(&stmt.h_master);
    let expected_tape_bytes = NUM_WORD_ANDS * 4;

    // Reconstruct all M × N preprocessing commitments
    let mut commitments = vec![[[0u8; 32]; N_PARTIES]; M_ROUNDS];
    let mut checked_cursor = 0usize;
    let mut online_cursor = 0usize;

    for r in 0..M_ROUNDS {
        if !is_online[r] {
            let rseed = &proof.checked_round_seeds[checked_cursor];
            checked_cursor += 1;
            let pseeds = derive_party_seeds(&proof.salt, r as u16, rseed);
            let (mut prep, t_lam) = PrepOps::new(&proof.salt, r as u16, &pseeds);
            let _ = eval_pi_wrap(&mut prep, &t_lam, &e_words);
            let aux_bytes = words_to_le_bytes(&prep.aux);
            for p in 0..(N_PARTIES - 1) {
                commitments[r][p] = commit_party(&proof.salt, r as u16, p as u8, &pseeds[p], None);
            }
            commitments[r][N_PARTIES - 1] = commit_party(
                &proof.salt,
                r as u16,
                (N_PARTIES - 1) as u8,
                &pseeds[N_PARTIES - 1],
                Some(&aux_bytes),
            );
        } else {
            let slot = online_cursor;
            online_cursor += 1;
            let miss = missing_parties[slot];
            let op = &proof.online_rounds[slot];
            if op.opened_seeds.len() != N_PARTIES - 1
                || op.missing_broadcast.len() != expected_tape_bytes
            {
                return false;
            }
            if miss == N_PARTIES - 1 {
                if op.aux.is_some() {
                    return false;
                }
            } else {
                match &op.aux {
                    Some(a) if a.len() == expected_tape_bytes => {}
                    _ => return false,
                }
            }

            let mut seed_i = 0usize;
            for p in 0..N_PARTIES {
                if p == miss {
                    commitments[r][p] = op.missing_commitment;
                } else {
                    let seed = &op.opened_seeds[seed_i];
                    seed_i += 1;
                    let aux_ref = if p == N_PARTIES - 1 {
                        op.aux.as_deref()
                    } else {
                        None
                    };
                    commitments[r][p] = commit_party(&proof.salt, r as u16, p as u8, seed, aux_ref);
                }
            }
        }
    }

    // Verify Phase-1 Fiat-Shamir hash
    let h1_check = compute_h1(&proof.salt, stmt, &commitments);
    if h1_check != proof.h1 {
        return false;
    }

    // Verify Phase-2 online executions
    let mut t_hats = [[0u32; 8]; TAU_ONLINE];
    let mut msg_hashes = [[[0u8; 32]; N_PARTIES]; TAU_ONLINE];

    for (slot, &r) in online_set.iter().enumerate() {
        let miss = missing_parties[slot];
        let op = &proof.online_rounds[slot];
        t_hats[slot] = op.t_hat;

        let aux_words = op.aux.as_deref().map(le_bytes_to_words);
        let miss_bc_words = le_bytes_to_words(&op.missing_broadcast);

        let (mut ops, t_online) = VerifierOnlineOps::new(
            &proof.salt,
            r as u16,
            miss,
            &op.opened_seeds,
            aux_words.as_deref(),
            &miss_bc_words,
            &op.t_hat,
        );
        let (out1, out2) = eval_pi_wrap(&mut ops, &t_online, &e_words);

        // Derive the hidden party's required output shares so that out1 == h_t and out2 == h_master
        let mut out1_miss_lam = [0u32; 8];
        let mut out2_miss_lam = [0u32; 8];
        for i in 0..8 {
            let mut sum1 = out1[i].hat ^ h_t_words[i];
            let mut sum2 = out2[i].hat ^ h_master_words[i];
            for p in 0..N_PARTIES {
                if p != miss {
                    sum1 ^= out1[i].lam[p];
                    sum2 ^= out2[i].lam[p];
                }
            }
            out1_miss_lam[i] = sum1;
            out2_miss_lam[i] = sum2;
        }

        for p in 0..N_PARTIES {
            if p == miss {
                msg_hashes[slot][p] = hash_party_messages(
                    &proof.salt,
                    r as u16,
                    p as u8,
                    &miss_bc_words,
                    &out1_miss_lam,
                    &out2_miss_lam,
                );
            } else {
                let out1_lam: [u32; 8] = core::array::from_fn(|i| out1[i].lam[p]);
                let out2_lam: [u32; 8] = core::array::from_fn(|i| out2[i].lam[p]);
                msg_hashes[slot][p] = hash_party_messages(
                    &proof.salt,
                    r as u16,
                    p as u8,
                    &ops.broadcasts[p],
                    &out1_lam,
                    &out2_lam,
                );
            }
        }
    }

    let h2_check = compute_h2(&proof.h1, &t_hats, &msg_hashes);
    h2_check == proof.h2
}

fn compute_sample_h1(
    salt: &[u8; 32],
    stmt: &SampleStatement,
    commitments: &[[[u8; 32]; N_PARTIES]],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"hashwick:zk:sample:ch1:v1");
    h.update(salt);
    h.update(stmt.h_master);
    h.update(stmt.tag16);
    h.update(stmt.k_item);
    for round_comms in commitments {
        for c in round_comms {
            h.update(c);
        }
    }
    h.finalize().into()
}

/// Generate a 2-block post-quantum zero-knowledge proof `pi_sample` attesting that:
/// - `SHA256(k_master) == stmt.h_master`
/// - `SHA256(stmt.tag16 || k_master) == stmt.k_item`
/// Reveals zero bits of `k_master` or any unrevealed sibling artifact keys.
pub fn prove_sample(stmt: &SampleStatement, k_master: &[u8; 32]) -> Result<SampleProof, ZkError> {
    if hashwick_crypto::master_key_commitment(k_master) != stmt.h_master {
        return Err(ZkError::InvalidWitness);
    }
    if hashwick_crypto::derive_item_key_from_tag(&stmt.tag16, k_master) != stmt.k_item {
        return Err(ZkError::InvalidWitness);
    }

    let k_words = bytes32_to_words(k_master);
    let tag16_words = bytes16_to_words_pub(&stmt.tag16);

    let mut salt = [0u8; 32];
    OsRng.fill_bytes(&mut salt);

    let mut round_seeds = vec![[0u8; 16]; M_ROUNDS];
    for rs in &mut round_seeds {
        OsRng.fill_bytes(rs);
    }

    let mut party_seeds_all = Vec::with_capacity(M_ROUNDS);
    let mut aux_all = Vec::with_capacity(M_ROUNDS);
    let mut commitments = vec![[[0u8; 32]; N_PARTIES]; M_ROUNDS];

    for r in 0..M_ROUNDS {
        let pseeds = derive_party_seeds(&salt, r as u16, &round_seeds[r]);
        let (mut prep, k_lam) = PrepOps::new(&salt, r as u16, &pseeds);
        let _ = eval_pi_sample(&mut prep, &k_lam, &tag16_words);
        debug_assert_eq!(prep.aux.len(), NUM_SAMPLE_WORD_ANDS);

        let aux_bytes = words_to_le_bytes(&prep.aux);
        for p in 0..(N_PARTIES - 1) {
            commitments[r][p] = commit_party(&salt, r as u16, p as u8, &pseeds[p], None);
        }
        commitments[r][N_PARTIES - 1] = commit_party(
            &salt,
            r as u16,
            (N_PARTIES - 1) as u8,
            &pseeds[N_PARTIES - 1],
            Some(&aux_bytes),
        );

        party_seeds_all.push(pseeds);
        aux_all.push(prep.aux);
    }

    let h1 = compute_sample_h1(&salt, stmt, &commitments);
    let online_set = select_online_rounds(&h1);

    let mut k_hats = [[0u32; 8]; TAU_ONLINE];
    let mut msg_hashes = [[[0u8; 32]; N_PARTIES]; TAU_ONLINE];
    let mut online_broadcasts: Vec<Vec<Vec<u32>>> = Vec::with_capacity(TAU_ONLINE);

    for (slot, &r) in online_set.iter().enumerate() {
        let (mut ops, k_online, k_hat) =
            ProverOnlineOps::new(&salt, r as u16, &party_seeds_all[r], &aux_all[r], &k_words);
        let (out1, out2) = eval_pi_sample(&mut ops, &k_online, &tag16_words);
        k_hats[slot] = k_hat;

        for p in 0..N_PARTIES {
            let out1_lam: [u32; 8] = core::array::from_fn(|i| out1[i].lam[p]);
            let out2_lam: [u32; 8] = core::array::from_fn(|i| out2[i].lam[p]);
            msg_hashes[slot][p] = hash_party_messages(
                &salt,
                r as u16,
                p as u8,
                &ops.broadcasts[p],
                &out1_lam,
                &out2_lam,
            );
        }
        online_broadcasts.push(ops.broadcasts);
    }

    let h2 = compute_h2(&h1, &k_hats, &msg_hashes);
    let missing_parties = select_missing_parties(&h2);

    let mut is_online = [false; M_ROUNDS];
    for &r in &online_set {
        is_online[r] = true;
    }

    let mut checked_round_seeds = Vec::with_capacity(M_ROUNDS - TAU_ONLINE);
    for r in 0..M_ROUNDS {
        if !is_online[r] {
            checked_round_seeds.push(round_seeds[r]);
        }
    }

    let mut online_rounds = Vec::with_capacity(TAU_ONLINE);
    for (slot, &r) in online_set.iter().enumerate() {
        let miss = missing_parties[slot];
        let mut opened_seeds = Vec::with_capacity(N_PARTIES - 1);
        for p in 0..N_PARTIES {
            if p != miss {
                opened_seeds.push(party_seeds_all[r][p]);
            }
        }
        let aux = if miss != N_PARTIES - 1 {
            Some(words_to_le_bytes(&aux_all[r]))
        } else {
            None
        };
        let missing_broadcast = words_to_le_bytes(&online_broadcasts[slot][miss]);
        online_rounds.push(OnlineRoundProof {
            opened_seeds,
            missing_commitment: commitments[r][miss],
            t_hat: k_hats[slot],
            aux,
            missing_broadcast,
        });
    }

    Ok(SampleProof {
        version: PROOF_VERSION,
        salt,
        h1,
        h2,
        checked_round_seeds,
        online_rounds,
    })
}

/// Verify a 2-block post-quantum zero-knowledge proof `pi_sample` against `(h_master, tag16, k_item)`.
pub fn verify_sample(stmt: &SampleStatement, proof: &SampleProof) -> bool {
    if proof.version != PROOF_VERSION
        || proof.checked_round_seeds.len() != M_ROUNDS - TAU_ONLINE
        || proof.online_rounds.len() != TAU_ONLINE
    {
        return false;
    }

    let online_set = select_online_rounds(&proof.h1);
    let missing_parties = select_missing_parties(&proof.h2);

    let mut is_online = [false; M_ROUNDS];
    for &r in &online_set {
        is_online[r] = true;
    }

    let tag16_words = bytes16_to_words_pub(&stmt.tag16);
    let h_master_words = bytes32_to_words(&stmt.h_master);
    let k_item_words = bytes32_to_words(&stmt.k_item);
    let expected_tape_bytes = NUM_SAMPLE_WORD_ANDS * 4;

    let mut commitments = vec![[[0u8; 32]; N_PARTIES]; M_ROUNDS];
    let mut checked_cursor = 0usize;
    let mut online_cursor = 0usize;

    for r in 0..M_ROUNDS {
        if !is_online[r] {
            let rseed = &proof.checked_round_seeds[checked_cursor];
            checked_cursor += 1;
            let pseeds = derive_party_seeds(&proof.salt, r as u16, rseed);
            let (mut prep, k_lam) = PrepOps::new(&proof.salt, r as u16, &pseeds);
            let _ = eval_pi_sample(&mut prep, &k_lam, &tag16_words);
            let aux_bytes = words_to_le_bytes(&prep.aux);
            for p in 0..(N_PARTIES - 1) {
                commitments[r][p] = commit_party(&proof.salt, r as u16, p as u8, &pseeds[p], None);
            }
            commitments[r][N_PARTIES - 1] = commit_party(
                &proof.salt,
                r as u16,
                (N_PARTIES - 1) as u8,
                &pseeds[N_PARTIES - 1],
                Some(&aux_bytes),
            );
        } else {
            let slot = online_cursor;
            online_cursor += 1;
            let miss = missing_parties[slot];
            let op = &proof.online_rounds[slot];
            if op.opened_seeds.len() != N_PARTIES - 1
                || op.missing_broadcast.len() != expected_tape_bytes
            {
                return false;
            }
            if miss == N_PARTIES - 1 {
                if op.aux.is_some() {
                    return false;
                }
            } else {
                match &op.aux {
                    Some(a) if a.len() == expected_tape_bytes => {}
                    _ => return false,
                }
            }

            let mut seed_i = 0usize;
            for p in 0..N_PARTIES {
                if p == miss {
                    commitments[r][p] = op.missing_commitment;
                } else {
                    let seed = &op.opened_seeds[seed_i];
                    seed_i += 1;
                    let aux_ref = if p == N_PARTIES - 1 {
                        op.aux.as_deref()
                    } else {
                        None
                    };
                    commitments[r][p] = commit_party(&proof.salt, r as u16, p as u8, seed, aux_ref);
                }
            }
        }
    }

    let h1_check = compute_sample_h1(&proof.salt, stmt, &commitments);
    if h1_check != proof.h1 {
        return false;
    }

    let mut k_hats = [[0u32; 8]; TAU_ONLINE];
    let mut msg_hashes = [[[0u8; 32]; N_PARTIES]; TAU_ONLINE];

    for (slot, &r) in online_set.iter().enumerate() {
        let miss = missing_parties[slot];
        let op = &proof.online_rounds[slot];
        k_hats[slot] = op.t_hat;

        let aux_words = op.aux.as_deref().map(le_bytes_to_words);
        let miss_bc_words = le_bytes_to_words(&op.missing_broadcast);

        let (mut ops, k_online) = VerifierOnlineOps::new(
            &proof.salt,
            r as u16,
            miss,
            &op.opened_seeds,
            aux_words.as_deref(),
            &miss_bc_words,
            &op.t_hat,
        );
        let (out1, out2) = eval_pi_sample(&mut ops, &k_online, &tag16_words);

        let mut out1_miss_lam = [0u32; 8];
        let mut out2_miss_lam = [0u32; 8];
        for i in 0..8 {
            let mut sum1 = out1[i].hat ^ h_master_words[i];
            let mut sum2 = out2[i].hat ^ k_item_words[i];
            for p in 0..N_PARTIES {
                if p != miss {
                    sum1 ^= out1[i].lam[p];
                    sum2 ^= out2[i].lam[p];
                }
            }
            out1_miss_lam[i] = sum1;
            out2_miss_lam[i] = sum2;
        }

        for p in 0..N_PARTIES {
            if p == miss {
                msg_hashes[slot][p] = hash_party_messages(
                    &proof.salt,
                    r as u16,
                    p as u8,
                    &miss_bc_words,
                    &out1_miss_lam,
                    &out2_miss_lam,
                );
            } else {
                let out1_lam: [u32; 8] = core::array::from_fn(|i| out1[i].lam[p]);
                let out2_lam: [u32; 8] = core::array::from_fn(|i| out2[i].lam[p]);
                msg_hashes[slot][p] = hash_party_messages(
                    &proof.salt,
                    r as u16,
                    p as u8,
                    &ops.broadcasts[p],
                    &out1_lam,
                    &out2_lam,
                );
            }
        }
    }

    let h2_check = compute_h2(&proof.h1, &k_hats, &msg_hashes);
    h2_check == proof.h2
}
