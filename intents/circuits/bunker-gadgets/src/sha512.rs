//! SHA-512 over 64-bit words: the message schedule and the compression, with every word as its
//! 64 little-endian bits. Each sum of words is reduced mod 2^64 by its bits.

use xark::{Field, require_eq};
use xark_bits::{ch, maj3, rotr64, to_bits64, xor3_64};

pub const K: [u64; 80] = [
    4794697086780616226,
    8158064640168781261,
    13096744586834688815,
    16840607885511220156,
    4131703408338449720,
    6480981068601479193,
    10538285296894168987,
    12329834152419229976,
    15566598209576043074,
    1334009975649890238,
    2608012711638119052,
    6128411473006802146,
    8268148722764581231,
    9286055187155687089,
    11230858885718282805,
    13951009754708518548,
    16472876342353939154,
    17275323862435702243,
    1135362057144423861,
    2597628984639134821,
    3308224258029322869,
    5365058923640841347,
    6679025012923562964,
    8573033837759648693,
    10970295158949994411,
    12119686244451234320,
    12683024718118986047,
    13788192230050041572,
    14330467153632333762,
    15395433587784984357,
    489312712824947311,
    1452737877330783856,
    2861767655752347644,
    3322285676063803686,
    5560940570517711597,
    5996557281743188959,
    7280758554555802590,
    8532644243296465576,
    9350256976987008742,
    10552545826968843579,
    11727347734174303076,
    12113106623233404929,
    14000437183269869457,
    14369950271660146224,
    15101387698204529176,
    15463397548674623760,
    17586052441742319658,
    1182934255886127544,
    1847814050463011016,
    2177327727835720531,
    2830643537854262169,
    3796741975233480872,
    4115178125766777443,
    5681478168544905931,
    6601373596472566643,
    7507060721942968483,
    8399075790359081724,
    8693463985226723168,
    9568029438360202098,
    10144078919501101548,
    10430055236837252648,
    11840083180663258601,
    13761210420658862357,
    14299343276471374635,
    14566680578165727644,
    15097957966210449927,
    16922976911328602910,
    17689382322260857208,
    500013540394364858,
    748580250866718886,
    1242879168328830382,
    1977374033974150939,
    2944078676154940804,
    3659926193048069267,
    4368137639120453308,
    4836135668995329356,
    5532061633213252278,
    6448918945643986474,
    6902733635092675308,
    7801388544844847127,
];
pub const H0: [u64; 8] = [
    7640891576956012808,
    13503953896175478587,
    4354685564936845355,
    11912009170470909681,
    5840696475078001361,
    11170449401992604703,
    2270897969802886507,
    6620516959819538809,
];

fn shr64(a: [Field; 64], n: usize) -> [Field; 64] {
    let mut out = [Field::from(0u8); 64];
    let mut i = 0usize;
    while i < 64 {
        if i + n < 64 {
            out[i] = a[i + n];
        }
        i += 1;
    }
    out
}

fn val(w: [Field; 64]) -> Field {
    let mut acc = Field::from(0u8);
    let mut pow = Field::from(1u8);
    let mut i = 0usize;
    while i < 64 {
        acc = acc + w[i] * pow;
        pow = pow + pow;
        i += 1;
    }
    acc
}

/// The low 64 bits of `sum < 2^N`, in N rows (the 64-bit analogue of xark_bits::reduce).
fn reduce64<const N: usize>(sum: Field) -> [Field; 64] {
    let mut bits = [Field::from(0u8); 252];
    let mut i = 0usize;
    while i < N - 1 {
        bits[i] = Field::hint_bit(sum, i);
        i += 1;
    }
    let mut acc = Field::from(0u8);
    let mut pow = Field::from(1u8);
    let mut i = 0usize;
    while i < N - 1 {
        bits[i].require_bool();
        acc = acc + bits[i] * pow;
        pow = pow + pow;
        i += 1;
    }
    let top = sum - acc;
    require_eq(top * (top - pow), Field::from(0u8));
    let mut out = [Field::from(0u8); 64];
    let mut i = 0usize;
    while i < 64 {
        out[i] = bits[i];
        i += 1;
    }
    out
}

fn read(arr: [[Field; 64]; 80], t: usize) -> [Field; 64] {
    let mut out = [Field::from(0u8); 64];
    let mut j = 0usize;
    while j < 64 {
        out[j] = arr[t][j];
        j += 1;
    }
    out
}

fn ch64(e: [Field; 64], f: [Field; 64], g: [Field; 64]) -> [Field; 64] {
    let mut out = [Field::from(0u8); 64];
    let mut i = 0usize;
    while i < 64 {
        out[i] = ch(e[i], f[i], g[i]);
        i += 1;
    }
    out
}

fn maj64(a: [Field; 64], b: [Field; 64], c: [Field; 64]) -> [Field; 64] {
    let mut out = [Field::from(0u8); 64];
    let mut i = 0usize;
    while i < 64 {
        out[i] = maj3(a[i], b[i], c[i]);
        i += 1;
    }
    out
}

pub fn state_bits(h: [Field; 8]) -> [[Field; 64]; 8] {
    let mut out = [[Field::from(0u8); 64]; 8];
    let mut i = 0usize;
    while i < 8 {
        out[i] = to_bits64(h[i]);
        i += 1;
    }
    out
}

/// One SHA-512 compression of `block` into `state`.
pub fn compress(state: [[Field; 64]; 8], block: [Field; 16]) -> [[Field; 64]; 8] {
    let mut w = [[Field::from(0u8); 64]; 80];
    let mut t = 0usize;
    while t < 16 {
        w[t] = to_bits64(block[t]);
        t += 1;
    }
    while t < 80 {
        let w2 = read(w, t - 2);
        let w15 = read(w, t - 15);
        let s1 = xor3_64(rotr64(w2, 19), rotr64(w2, 61), shr64(w2, 6));
        let s0 = xor3_64(rotr64(w15, 1), rotr64(w15, 8), shr64(w15, 7));
        w[t] = reduce64::<67>(val(s1) + val(read(w, t - 7)) + val(s0) + val(read(w, t - 16)));
        t += 1;
    }

    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
    let mut t = 0usize;
    while t < 80 {
        let s1 = xor3_64(rotr64(e, 14), rotr64(e, 18), rotr64(e, 41));
        let t1 = val(h) + val(s1) + val(ch64(e, f, g)) + Field::from(K[t]) + val(read(w, t));
        let s0 = xor3_64(rotr64(a, 28), rotr64(a, 34), rotr64(a, 39));
        let t2 = val(s0) + val(maj64(a, b, c));
        h = g;
        g = f;
        f = e;
        e = reduce64::<68>(val(d) + t1);
        d = c;
        c = b;
        b = a;
        a = reduce64::<68>(t1 + t2);
        t += 1;
    }

    let rounds = [a, b, c, d, e, f, g, h];
    let mut out = [[Field::from(0u8); 64]; 8];
    let mut i = 0usize;
    while i < 8 {
        out[i] = reduce64::<66>(val(state[i]) + val(rounds[i]));
        i += 1;
    }
    out
}
