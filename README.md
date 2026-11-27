[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/yansz54/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/yansz54/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-01-run-20261127

Squeeze 1280x720 RGBA screenshots into the smallest lossless PNG. One Node 22
program (`main.ts`) answers all 8 instances of a set in a single run, well
inside the 60-second wall, deterministically (two runs write byte-identical
files).

## How it works

1. **Decode** the stored RGBA input PNG with our own decoder.
2. **Analyse** the image — opaque? grey? at most 256 colours? a single fully
   transparent value? — and try every lossless form that can hold it exactly:
   palette (colour type 3, in count / luminance / first-occurrence order),
   grey (0) or grey+alpha (4), RGB (2) or RGBA (6), with a `tRNS` key when the
   image has one fully transparent value and is otherwise opaque.
3. **Filter** each row: fixed None, minimum-sum, or brute-force per-row choice
   scored by a small deflate over the preceding bytes. Forms and filters are
   screened by zlib at level 6; the smallest total (stream + PLTE/tRNS chunks)
   wins.
4. **Compress** the winner with our own optimal-parsing deflate, written from
   scratch: hash-chain LZ77 matching (several distance classes per position,
   Pareto-filtered, plus explicit previous-row candidates), dynamic programming
   over bit costs, length-limited Huffman codes built by package-merge, iterated
   with the previous parse's Huffman costs. The smaller of a dynamic- or
   fixed-Huffman emission is kept per block. A zlib level-9 stream of the same
   filtered data is kept as a fallback and the smaller of the two is written.
5. **Budget by work, not by time**: large inputs use a cheaper search
   (one candidate, shorter chain, one re-parse) so the set always finishes
   inside the wall. No clock, environment, or randomness is read, so two runs
   are byte-identical.

## Practice-set result (official scorer)

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat | 11,495 | 767.6 |
| i002 | rich | 49,340 | 736.0 |
| i003 | alpha | 95,836 | 741.2 |
| i004 | grey | 101,653 | 720.2 |
| i005 | flat | 15,487 | 780.3 |
| i006 | rich | 161,861 | 751.0 |
| i007 | alpha | 59,688 | 714.3 |
| i008 | grey | 23,140 | 757.9 |

**Total score: 746,043 / 1,000,000** (house baseline fixed-paeth 1.0.0: 420,399).
All 8 instances answered exactly (`passed: 1`).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`), creating each output
directory itself. Only Node built-ins are used; nothing is installed.

## License

MIT — see [LICENSE](LICENSE).
