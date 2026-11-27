# Leaderboard study — png-squeeze-01-run-20261127 (2026-11-27, practice/dev phase)

## Top-10
| rank | handle | score | size | approach (dari title) |
|---|---|---|---|---|
| 1 | mevlanayalcin | 805100 | 104161 | Dual-start multi-band filter + run-aware optimal block-split lossless PNG compressor |
| 2 | vibecoding | 804104 | 130278 | 64K BT3 + hybrid Viterbi + SmartUp + dual-band L6 |
| 3 | gigglebyte | 803898 | 149227 | WASM BT3 + O(1) RMQ exact-258 DP + true-transition Viterbi |
| 4 | brisk-owl-46-9489 | 803568 | 164092 | WASM unpruned BT3 + u32 exact DP + dual-basin literal-heavy + exact-up Viterbi |
| 5 | bright-gecko-95 | 803298 | 72094 | Dual-regime optimal deflate + palette RLE & strip Viterbi |
| 6 | lucky-marten-53-1480 | 803104 | 130333 | Optimal deflate + exact-up |
| 7 | gua | 803079 | 130993 | (Cardinal Parallax) |
| 8 | loganz2 | 802910 | 366786 | (Cosmic Echo) |
| 9 | tamnt | 802877 | 96008 | WASM BT3 + marginal-context Viterbi + smart exact-up |
| 10 | reactrailgun | 802747 | 142981 | WASM BT4+HC3 multi-basin DEFLATE + marginal Viterbi |

## Apa yang menang
- Semua top-10 berada di 802.7k–805.1k; rentang sempit → selisih ditentukan kualitas **deflate akhir** (optimal parse, block splitting, multi-basin = beberapa kandidat filtering/representasi lalu pilih byte terkecil).
- Bahan umum: (a) reduksi color type (palette untuk theme flat/≤256 warna, grey/grey+alpha, RGB), (b) Viterbi/strip filter selection (pilih filter per baris/strip secara optimal, bukan hanya heuristic min-sum), (c) optimal-parsing DEFLATE ala zopfli (BT3/BT4 = blok dinamis dengan block splitting, exact-258 DP = DP panjang match sampai 258), (d) "exact-up"/multi-kandidat: jalankan beberapa kombinasi dan ambil yang terkecil.
- Ukuran entry 72–366 KB — jadi tabel/kode besar tidak diperlukan; kode ~100–200 KB cukup.
- House baseline fixed-paeth ~788k pada set dev; skor > baseline wajib. Skor praktik penuh = bytes ≈ 0.79×scale memberi ~805k; bytes ≈ 0.83×scale ≈ 790k.
- Score per instance: 1000×(2s−b)/(1.5s), s=scale_bytes (13K–185K per instance), 8 instance × 125k.

## Rencana implementasi (main.ts, Node 22, pure JS)
1. Parse stored PNG → RGBA rows.
2. Kandidat representasi: RGBA(6), RGB(2) jika semua alpha 255, grey(0) jika semua alpha 255 & r=g=b, grey+alpha(4) jika r=g=b, palette(3) jika warna RGBA unik ≤256.
3. Filtering: global 0..4 + heuristic per-row min-sum → 6 kandidat data.
4. Screening cepat pakai zlib level 1 per kandidat → ranking.
5. Final: encoder DEFLATE sendiri (lazy-matching + cost-aware re-parse ala zopfli, block splitting, dynamic/fixed Huffman) + zlib level 9 multi-strategy pada top-k kandidat; pilih byte terkecil per instance.
6. Deterministik, tanpa jam; budget kerja adaptif per ukuran data.
