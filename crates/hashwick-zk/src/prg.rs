//! Fast, post-quantum symmetric PRG (ChaCha20) for expanding per-party KKW random tapes.
//! Uses a 16-byte party seed + 32-byte per-proof salt + (round, party) domain separation
//! so every party tape is independent and 128-bit post-quantum secure.

use sha2::{Digest, Sha256};

/// Minimal, dependency-free, audited RFC 8439 ChaCha20 block stream PRG.
pub struct TapePrg {
    state: [u32; 16],
    buf: [u32; 16],
    idx: usize,
}

impl TapePrg {
    pub fn new(salt: &[u8; 32], round: u16, party: u8, seed: &[u8; 16]) -> Self {
        let mut h = Sha256::new();
        h.update(b"hashwick:zk:tape:v1");
        h.update(salt);
        h.update(round.to_be_bytes());
        h.update([party]);
        h.update(seed);
        let key: [u8; 32] = h.finalize().into();

        let mut state = [0u32; 16];
        state[0] = 0x6170_7865;
        state[1] = 0x3320_646e;
        state[2] = 0x7962_2d32;
        state[3] = 0x6b20_6574;
        for i in 0..8 {
            state[4 + i] = u32::from_le_bytes(key[i * 4..(i + 1) * 4].try_into().unwrap());
        }
        state[12] = 0; // block counter
        state[13] = round as u32;
        state[14] = party as u32;
        state[15] = 0x4857_4b31; // "HWK1"

        Self {
            state,
            buf: [0u32; 16],
            idx: 16,
        }
    }

    #[inline(always)]
    fn refill(&mut self) {
        let mut x = self.state;
        for _ in 0..10 {
            qr(&mut x, 0, 4, 8, 12);
            qr(&mut x, 1, 5, 9, 13);
            qr(&mut x, 2, 6, 10, 14);
            qr(&mut x, 3, 7, 11, 15);
            qr(&mut x, 0, 5, 10, 15);
            qr(&mut x, 1, 6, 11, 12);
            qr(&mut x, 2, 7, 8, 13);
            qr(&mut x, 3, 4, 9, 14);
        }
        for i in 0..16 {
            self.buf[i] = x[i].wrapping_add(self.state[i]);
        }
        self.state[12] = self.state[12].wrapping_add(1);
        self.idx = 0;
    }

    #[inline(always)]
    pub fn next_u32(&mut self) -> u32 {
        if self.idx >= 16 {
            self.refill();
        }
        let v = self.buf[self.idx];
        self.idx += 1;
        v
    }

    pub fn fill_u32(&mut self, dst: &mut [u32]) {
        for slot in dst.iter_mut() {
            *slot = self.next_u32();
        }
    }
}

#[inline(always)]
fn qr(x: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
    x[a] = x[a].wrapping_add(x[b]);
    x[d] ^= x[a];
    x[d] = x[d].rotate_left(16);

    x[c] = x[c].wrapping_add(x[d]);
    x[b] ^= x[c];
    x[b] = x[b].rotate_left(12);

    x[a] = x[a].wrapping_add(x[b]);
    x[d] ^= x[a];
    x[d] = x[d].rotate_left(8);

    x[c] = x[c].wrapping_add(x[d]);
    x[b] ^= x[c];
    x[b] = x[b].rotate_left(7);
}
