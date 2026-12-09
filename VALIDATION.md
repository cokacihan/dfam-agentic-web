# Deterministic STL Geometry Validation Report

This report is generated deterministically by [`scripts/generate_validation.mjs`](scripts/generate_validation.mjs) using watertight analytical solids and closed-form mathematical reference formulas. No real machine, laser, or manufacturing process parameters are used.

Reproduce locally:

```bash
node scripts/generate_validation.mjs
```

## 1. Analytical Accuracy Matrix

| Solid | Metric | Analytical | Measured | Abs Error | Rel Error | Unit |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Box (40x30x20 mm) | Volume | 24000.000 | 24000.000 | +0.000 | 0.0000% | mm^3 |
| Box (40x30x20 mm) | Surface Area | 5200.000 | 5200.000 | +0.000 | 0.0000% | mm^2 |
| Box (40x30x20 mm) | +Z_UP Overhang Area | 0.000 | 0.000 | +0.000 | 0.0000% | mm^2 |
| Box (40x30x20 mm) | +Z_UP Base Contact Area | 1200.000 | 1200.000 | +0.000 | 0.0000% | mm^2 |
| Box (40x30x20 mm) | Min Wall Thickness (BVH) | 20.000 | 20.000 | +0.000 | 0.0000% | mm |
| Box (40x30x20 mm) | +Z_UP Support Volume | 0.000 | 0.000 | +0.000 | 0.0000% | mm^3 |
| Box (40x30x20 mm) | +Z_UP Layer Count (0.2 mm step) | 100.000 | 100.000 | +0.000 | 0.0000% | layers |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | Volume (vs Smooth) | 19226.547 | 19195.677 | -30.870 | 0.1606% | mm^3 |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | Volume (vs N-gon Exact) | 19195.677 | 19195.677 | +0.000 | 0.0000% | mm^3 |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | Surface Area (vs Smooth) | 7690.619 | 7685.987 | -4.632 | 0.0602% | mm^2 |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | Surface Area (vs N-gon Exact) | 7685.987 | 7685.987 | -0.000 | 0.0000% | mm^2 |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | +Z_UP Overhang Area | 0.000 | 0.000 | +0.000 | 0.0000% | mm^2 |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | +Z_UP Base Contact (vs Smooth) | 640.885 | 639.856 | -1.029 | 0.1605% | mm^2 |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | Min Wall Thickness (vs Smooth Ro-Ri) | 6.000 | 5.993 | -0.007 | 0.1167% | mm |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | Min Wall Thickness (vs N-gon Exact) | 5.993 | 5.993 | +0.000 | 0.0038% | mm |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | +Z_UP Support Volume | 0.000 | 0.000 | +0.000 | 0.0000% | mm^3 |
| Hollow Cylinder (Ro=20, Ri=14, H=30, N=64) | +Z_UP Layer Count (0.2 mm step) | 150.000 | 150.000 | +0.000 | 0.0000% | layers |
| Perforated Plate (50x50x6, R=8, N=64) | Volume (vs Smooth) | 13793.628 | 13795.565 | +1.937 | 0.0140% | mm^3 |
| Perforated Plate (50x50x6, R=8, N=64) | Volume (vs N-gon Exact) | 13795.565 | 13795.565 | -0.000 | 0.0000% | mm^3 |
| Perforated Plate (50x50x6, R=8, N=64) | Surface Area (vs Smooth) | 6099.469 | 6099.994 | +0.525 | 0.0086% | mm^2 |
| Perforated Plate (50x50x6, R=8, N=64) | +Z_UP Overhang Area | 0.000 | 0.000 | +0.000 | 0.0000% | mm^2 |
| Perforated Plate (50x50x6, R=8, N=64) | +Z_UP Base Contact (vs Smooth) | 2298.938 | 2299.261 | +0.323 | 0.0140% | mm^2 |
| Perforated Plate (50x50x6, R=8, N=64) | +X_UP Bore Overhang (vs Smooth) | 75.398 | 75.368 | -0.030 | 0.0401% | mm^2 |
| Perforated Plate (50x50x6, R=8, N=64) | +X_UP Base Contact | 300.000 | 300.000 | +0.000 | 0.0000% | mm^2 |
| Perforated Plate (50x50x6, R=8, N=64) | Min Wall Thickness (BVH) | 6.000 | 6.000 | +0.000 | 0.0000% | mm |
| Perforated Plate (50x50x6, R=8, N=64) | +X_UP Bore Support Vol (vs Smooth) | 987.186 | 986.217 | -0.969 | 0.0981% | mm^3 |
| Conformal L-Bracket (90x45x30 mm) | Volume | 58500.000 | 58500.000 | +0.000 | 0.0000% | mm^3 |
| Conformal L-Bracket (90x45x30 mm) | Surface Area | 13400.000 | 13400.000 | +0.000 | 0.0000% | mm^2 |
| Conformal L-Bracket (90x45x30 mm) | +Z_UP Overhang Area | 0.000 | 0.000 | +0.000 | 0.0000% | mm^2 |
| Conformal L-Bracket (90x45x30 mm) | +Z_UP Base Contact | 4050.000 | 4050.000 | +0.000 | 0.0000% | mm^2 |
| Conformal L-Bracket (90x45x30 mm) | -Z_UP Overhang Area | 3150.000 | 3150.000 | +0.000 | 0.0000% | mm^2 |
| Conformal L-Bracket (90x45x30 mm) | -Z_UP Base Contact | 900.000 | 900.000 | +0.000 | 0.0000% | mm^2 |
| Conformal L-Bracket (90x45x30 mm) | -X_UP Overhang Area | 900.000 | 900.000 | +0.000 | 0.0000% | mm^2 |
| Conformal L-Bracket (90x45x30 mm) | -X_UP Base Contact | 450.000 | 450.000 | +0.000 | 0.0000% | mm^2 |
| Conformal L-Bracket (90x45x30 mm) | Min Wall Thickness (BVH) | 10.000 | 10.000 | +0.000 | 0.0000% | mm |
| Conformal L-Bracket (90x45x30 mm) | +Z_UP Support Volume | 0.000 | 0.000 | +0.000 | 0.0000% | mm^3 |
| Conformal L-Bracket (90x45x30 mm) | -Z_UP Support Volume | 63000.000 | 63000.000 | +0.000 | 0.0000% | mm^3 |
| Conformal L-Bracket (90x45x30 mm) | -X_UP Support Volume | 63000.000 | 63000.000 | +0.000 | 0.0000% | mm^3 |
| Conformal L-Bracket (90x45x30 mm) | +Z_UP Layer Count (0.2 mm step) | 150.000 | 150.000 | +0.000 | 0.0000% | layers |

## 2. Polygonal Discretization Convergence (Hollow Cylinder Ro=20, Ri=14, H=30 mm)

Because STL approximates smooth cylinders with inscribed N-gons, smooth analytical error converges toward zero as O(1/N^2) while matching the exact inscribed N-gon formula to float32 binary quantization precision:

| Segments (N) | Triangles | Watertight | Smooth Volume (mm^3) | N-gon Exact (mm^3) | Measured Volume (mm^3) | Rel Error vs Smooth | Rel Error vs N-gon |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 32 | 256 | true | 19226.547 | 19103.244 | 19103.244 | 0.6413% | 0.00000% |
| 64 | 512 | true | 19226.547 | 19195.677 | 19195.677 | 0.1606% | 0.00000% |
| 128 | 1024 | true | 19226.547 | 19218.827 | 19218.826 | 0.0402% | 0.00000% |

## 3. Malformed & Edge-Case Input Suite

| Case ID | Scenario | Outcome | Pass |
| --- | --- | --- | --- |
| `empty_string` | Empty ASCII STL string | ok=false (STL text is empty.) | PASS |
| `empty_buffer` | 0-byte Uint8Array binary buffer | ok=false (STL file is empty.) | PASS |
| `truncated_header` | Truncated binary STL (<84 bytes) | ok=false (Binary STL is shorter than the 84-byte header.) | PASS |
| `binary_length_mismatch` | Binary STL byte count != 84 + 50 * N | ok=false (Binary STL length (680 bytes) does not match 12 triangles (expected 684 bytes).) | PASS |
| `triangle_cap_100001` | Binary STL exceeding MAX_TRIANGLES (100000) | ok=false (Binary STL declares 100001 triangles, exceeding the maximum limit of 100000 triangles.) | PASS |
| `ascii_nan` | ASCII STL containing NaN coordinate | ok=false (Non-finite vertex coordinate on line 4.) | PASS |
| `binary_nan` | Binary STL containing IEEE-754 NaN float32 vertex | ok=false (Non-finite vertex coordinate in binary triangle 1.) | PASS |
| `unsupported_unit` | Unsupported coordinate unit ('km') | ok=false (Unsupported unit "km". Choose "mm", "cm", or "in".) | PASS |
| `degenerate_triangle` | Collinear zero-area triangle flagged & volumeReliable=false | ok=true, isWatertight=false, volumeReliable=false | PASS |
| `open_shell` | Open-top box missing +Z lid (4 boundary edges, volumeReliable=false) | ok=true, isWatertight=false, volumeReliable=false | PASS |
| `inverted_winding` | Closed cube with inward-inverted winding (negative signed volume, volumeReliable=false) | ok=true, isWatertight=true, volumeReliable=false | PASS |
| `non_manifold_edge` | Non-manifold edge shared by 3 triangles (volumeReliable=false) | ok=true, isWatertight=false, volumeReliable=false | PASS |
| `binary_solid_header_trap` | Binary STL whose 80-byte header starts with 'solid ' parses accurately | ok=true, isWatertight=true, volumeReliable=true | PASS |

## 4. Measured 100,000-Triangle Runtime & Memory Benchmark

- Environment: Node `v24.13.1` on `win32/x64` (16 logical CPUs)
- Benchmark solid: Watertight 12,500-segment hollow cylinder (**100,000 triangles**, Binary STL 4.77 MB)
- Watertight / edge pairs matched: `true` (`150,000` edge pairs)
- Volume reliable: `true` (Measured `62831.850` mm^3 vs N-gon exact `62831.850` mm^3, error `0.00000%`)
- Measured execution durations (3 runs): 616.00 ms, 482.55 ms, 544.90 ms
- Summary latency: **min 482.55 ms**, **median 544.90 ms**, **max 616.00 ms**
- Peak V8 heap delta observed during parse + analysis: `46.09 MB`
