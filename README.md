# Stereogram Walker

A walkable 3D landscape shown only as an animated random dot stereogram (SIRDS, "slumppunktsstereogram").
Walk with the arrow keys and the hidden 3D picture follows you, with the dots staying attached to the world
as much as the stereogram allows.

## Running it

Open `index.html` in Chrome or Safari:

```bash
open index.html
```

No build step or internet connection is needed. If your browser refuses to run it from a file, serve the
folder instead and open http://localhost:8765:

```bash
python3 -m http.server 8765
```

## Viewing

Look *through* the screen (wall-eyed / parallel viewing) until the two guide dots at the top become three,
then let the picture sharpen. Press `T` for a guided walk so you can keep your eyes relaxed while moving.
If it is hard to lock on, try changing the pattern width with `[` `]`.

| Keys | |
|---|---|
| `↑` `↓` / `←` `→` | walk / turn (`A` `D` sidestep, `Shift` run) |
| `T` | guided tour |
| `1` `2` `3` `4` | dot mode: world-anchored / screen-anchored / fresh random / smooth depth |
| `P` | colour palette |
| `N` `M` | link strictness |
| `[` `]`, `,` `.`, `-` `=` | pattern width, depth strength, dot size |
| `V` | show the depth map (cheat) |
| `G`, `H`, `R` | guide dots, settings panel, new dots |

## How the dots stay put

The world is rendered on the GPU into a float buffer that holds, per pixel, its depth plus where that same 3D
point was on screen in the previous frame (moving objects such as the windmill sails included). The
stereogram is then built on the CPU, one scanline at a time, split across Web Workers.

1. **Constraints.** The classic Thimbleby/Inglis/Witten algorithm links every pair of pixels that the two
   eyes see as the same 3D point. The links form chains across the row and each chain must be one colour.
   There is only one free choice per chain, so dots can never simply be painted onto the 3D surfaces.
2. **Votes.** Each link looks up the dots that sat at its 3D point's left-eye and right-eye positions last
   frame and votes for their colours. Every dot also carries a sub-pixel position, so slow movement
   accumulates instead of rounding away, and a dot carries over into exactly one pixel. Pixels that no old dot
   reaches (surfaces growing on screen, things coming into view) start with fresh random dots.
3. **Colouring.** A dynamic program over each chain picks the colours that respect the most history. Link
   strictness is the price of breaking a link, which leaves one point that the eyes see in different colours.
   ∞ means the stereogram is always exact.
4. **Renewal.** When nothing moves, every dot stays exactly where it is. With pure sideways motion nearly every
   dot survives. But as soon as a surface gets nearer or further, the left-eye and right-eye pairs re-shuffle
   by about a pixel per frame (on near ground, even while turning), and a chain gathers votes from several
   old chains. If the majority simply wins, neighbouring colours copy each other until the pattern coarsens
   into blobs with no depth left in them. So a chain is re-randomised with a probability proportional to the
   share of its dots that just lost. The "chain renewal" slider sets that gain.

So the answer to "can the dots be stable?" is: fully, when standing still and for pure sideways motion;
mostly, for distant things; and only partly for nearby surfaces you move towards. In a simulated brisk walk
towards a wall at 60 fps about 70% of dots keep their colour each frame, 0.4% of links are broken, and the
pattern stays as fine as a fresh random one.

The panel's stats show this live: *dots kept* is the share of dots that kept their colour, *links broken*
the share of unfused points, *chains renewed* how much fresh randomness was injected, and *pixels changed*
how much the screen changes. Switch to mode `2` (pattern fixed to the screen, the usual way to animate a
SIRDS) or `3` (new noise every frame) to compare.

## Smooth depth (mode 4)

Modes 1–3 link whole pixels, so depth only comes in as many steps as there are whole-pixel separations: about
a dozen with the default settings. The world then looks like flat cardboard layers. Mode 4 builds the
stereogram on the GPU instead, at the screen's own resolution, with separations that fall between pixels:

1. One pass works out every pixel's separation from the depth map and runs the same hidden-surface test.
2. Every pixel carries a pattern coordinate. Strip by strip from the left, each pixel copies the coordinate
   from one separation to its left, interpolating between the two pixels it lands between.
3. The last pass looks up the random-dot pattern at that coordinate and blends the two dots a pixel straddles,
   so dot edges sit at their exact sub-pixel positions in both eyes.

Depth is continuous: a decoder that searches for the best-matching separation gets within 0.05 px of the true
one on open ground, against up to half a pixel for whole-pixel links. A frame takes about 4–6 ms at 2048×1536
on an M1 Max. The dots are a function of the current depth map only, so anything whose depth doesn't change
(flat ground, the sky) keeps exactly the same dots, and a surface that comes nearer makes its dots slide
smoothly instead of flickering. Steep, grazing surfaces stretch their dots into short streaks, as in any SIRDS.

## Code

- `js/world.js`: procedural landscape (terrain, forest, village, stone circle, windmill, tower, lake) and collisions
- `js/sirds.js`: stereogram generator (`Sirds`) and the Web Worker pool (`SirdsPool`)
- `js/gpusirds.js`: smooth-depth stereogram on the GPU (`GpuSirds`)
- `js/main.js`: WebGL depth/motion pass, camera and tour, UI
- `js/mat4.js`: matrix helpers

## Ideas for later

- Wrap a small picture over the surfaces as the dot texture, as described in the original notes (start off
  screen, step each picture column along its chain).
- Per-surface palettes (ground, sky, foliage).
- A dungeon world with rooms.
