# PNG Squeeze — lossless screenshot compressor

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Depp121/png-squeeze-01.svg/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Depp121/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG compressor for 1280x720 RGBA screenshots, written for
[make.fun's "Squeeze screenshots into the smallest PNG" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).

`node main.ts` reads `/input/<id>/image.png` for the 8 instances of a set and
writes the smallest lossless PNG it can to `/output/<id>/image.png`, in one
run, deterministically, with Node's built-in modules only.

How it squeezes:

- **Colour reduction** — palette (colour type 3, up to 256 colours, transparent
  entries first, count / luminance / greedy-nearest orders), grey (type 0) or
  grey+alpha (type 4) when every pixel is grey, RGB (type 2) when opaque, RGBA
  (type 6) otherwise, plus a tRNS key when a single fully-transparent colour
  covers all transparency.
- **Filter search** — every row unfiltered, one fixed filter, or per-row
  minimum-sum, fewest-distinct-pairs, or brute force (each filter trial weighed
  by zlib at level 4 with the previous 32 KiB as dictionary), screened by zlib
  level 6.
- **Deflate choice** — the best two screened candidates are re-compressed at
  zlib level 6 / level 9 with memLevel 5 and 6 and default / filtered
  strategies (low memLevel wins on Node's zlib); the best candidate is also
  compressed by a pure-JS optimal-parse deflate (hash-chain matcher, DP
  optimal parse over length/distance tokens, per-block dynamic Huffman
  tables), and the smallest stream wins.

Practice-set score (kit `grade-local`): 721,548, vs the house baseline
fixed-paeth 1.0.0 at 420,399. Deterministic (two runs byte-identical);
~50 s for all 8 instances, peak RSS ~224 MB.

## License

MIT — see [LICENSE](LICENSE).
