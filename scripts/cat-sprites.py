#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow>=11", "numpy>=2", "scipy>=1.13"]
# ///
"""Generate an animal's sprite atlas for the back-office footer (the cats, or the
rabbit with its carrot): several actions that chain into each other without a
jump, in three flat coat tones so the coat can be swapped at runtime, plus fixed
tones for a prop that keeps its own colours (the carrot).

Why this shape (sources in the git history of this file's PR):
  - Motion comes from an image-to-video model; every frame is then turned into
    pixels by code. Image models failed at motion in 42 DAYBUN experiments and in
    our own (pose-guided sheets matched the pose at IoU 0.5).
  - Scenario Labs: first(+last)-frame pinning, treadmill wording, flat key, loop
    found by seam / motion baseline; sprite-gen: gait room, size hold.
  - Everything hangs off three still POSES (stand, sit, lie). Every clip starts
    and ends on one of them, pinned as first / last frame, so a clip's end is the
    next clip's start, pixel for pixel: the first and last grid of each clip are
    replaced by the pose's own grid.
  - A gait's intro, loop and outro are cut from ONE clip (stand -> walk -> stand):
    intro = frames before the loop, outro starts one whole number of periods after
    the loop starts, so leaving the loop at its boundary continues the same pose.
    An intro of many strides (a clip that settles into its loop late) keeps its
    first strides and its last, spliced where two frames match.
  - Returns (stand up, get up) are the time-reverse of the way down.
  - Sit and lie poses are the last frame of the clip that gets there, so identity
    and scale are the video's own, not a second image generation.

The rabbit is the same pipeline with one prop. Its still holds the carrot; a
second still is the carrot alone, which code lays on the floor (the pose a
pick-up starts from) and rotates (the frames of a tumble). A carrot that is not
touching the rabbit is never in the rabbit's frames (`largest` keeps one piece):
the page draws it then, from the carrot rows, and the atlas says at which frame
the drop lets go of it and the pick-up takes it back.

Atlas: one row per action, one SVG mask per tone (dark / body / light, then the
fixed tones). A page paints each coat mask with a CSS colour, so any coat is a
palette swap, and each fixed tone with the atlas's own paint.

Usage:
    export OPENROUTER_API_KEY=<your OpenRouter API key>
    scripts/cat-sprites.py stand --n 3         # candidate stills
    scripts/cat-sprites.py stand --use 2       # pick one, build canvas + geometry
    scripts/cat-sprites.py clips               # waves of video jobs, cached
    scripts/cat-sprites.py build               # grids, atlas, previews (free)
    scripts/cat-sprites.py --animal rabbit stand --n 3        # same steps, in .work/rabbit
    scripts/cat-sprites.py --animal rabbit stand --prop --n 2 # carrot candidates
    scripts/cat-sprites.py --animal rabbit stand --prop --use 1
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage

API = "https://openrouter.ai/api/v1"
SIDE = 640
STILL_MODEL = "google/gemini-3.1-flash-image"
VIDEO_MODEL = "bytedance/seedance-2.5"  # #1 Artificial Analysis image-to-video, Nov 2026
VIDEO_FPS = 24
ROWS, COLS = 34, 52  # one cell of the atlas, in sprite pixels
T_OUT = 232  # luminance at or above this is the white outline
COVER = 0.35  # a cell is on when this much of it is cat
COAT_TONES = ("dark", "body", "light")
PAW_SPACING = 120  # video px: contacts farther apart than this are different paws, not one that moved
HUE_SAT = 89  # PIL saturation (0-255): a pixel this saturated in a prop's hue range is the prop's, not the coat's


@dataclass(frozen=True)
class Species:
    """Everything that differs between two animals; the pipeline is the same."""

    noun: str
    atlas: str  # file prefix: <atlas>.json, <atlas>-<tone>.svg
    key: tuple[int, int, int]
    key_hue: float  # degrees
    key_sat: int  # PIL saturation (0-255) a key pixel has at least
    still_prompt: str
    common: str
    # name -> (first node, last node or None, seconds, prompt)
    clips: dict[str, tuple[str, str | None, int, str]]
    node_from: dict[str, str]  # pose = last frame of this clip
    # action -> how it is cut. fps for one-shots and cycles; gaits take theirs from the loop.
    actions: dict[str, dict]
    coats: dict[str, tuple[str, str, str]]
    base: str  # the node the generated still becomes
    mirror: dict[str, str]  # mirrored node -> the node it mirrors
    idle: tuple[str, str]  # one still frame of this node, for a pause
    reversals: dict[str, str]  # one-shot -> its time-reverse
    gait_pace: dict[str, float]
    pace_ref: str  # the gait the others' pace is relative to
    transition_rate: dict[str, float]
    stand_rows: int  # the base pose is this many sprite pixels tall
    fit: tuple[str, float]  # the base still fills this share of the canvas's width or height
    preview_coat: str
    hues: dict[str, tuple[float, float]] = field(default_factory=dict)  # fixed tone -> hue range, degrees
    paints: dict[str, str] = field(default_factory=dict)  # fixed tone -> its colour
    prop: str | None = None  # what the animal holds and the page draws when it is apart
    prop_prompt: str | None = None
    composites: dict[str, str] = field(default_factory=dict)  # pose -> the pose it is, the prop lying before it
    releases: tuple[str, ...] = ()  # one-shots in which the prop leaves the animal
    grabs: tuple[str, ...] = ()  # one-shots in which the animal takes it back
    pose_word: str = "standing"  # the gaits' end pose, for the reviewers
    page_note: str = "The animal as the page plays it, for a while. Does every move read as what it is, with no pop or slide?"
    notes: dict[str, str] = field(default_factory=dict)  # action -> what its reviewer must know

    @property
    def tones(self) -> tuple[str, ...]:
        return COAT_TONES + tuple(self.hues)


CAT = Species(
    noun="cat",
    atlas="atlas",
    key=(0, 255, 0),
    key_hue=120,
    key_sat=77,
    still_prompt=(
        "A single cat in exact side view facing right, standing in a neutral pose on all four legs: four "
        "paws planted flat on the ground, the legs straight and close together, head up, two clearly "
        "visible pointed triangular ears standing upright on top of the head, exactly one tail raised "
        "behind in a gentle curve with a rounded tip. Flat vector illustration in exactly three flat tones "
        "and nothing else: medium grey #8A8A8A for the body; dark grey #4A4A4A for tabby stripes across the "
        "back and tail, the inside of the ears, the tail tip and one small round eye; light grey #C4C4C4 "
        "for the muzzle, chest, belly and paws. No nose detail, no whiskers, no outline other than a clean "
        "pure white #FFFFFF border about 6 pixels wide around the whole cat. No gradients, no shading, no "
        "texture. The whole cat is visible with wide margins. CRITICAL BACKGROUND: flat chroma-key green "
        "exactly #00FF00, no gradient, no shadow, no ground line. No text."
    ),
    common=(
        " Static camera, no zoom, no pan, no cut. The cat stays on the same spot of the frame and keeps "
        "exactly its three flat grey tones, white outline and flat vector style, with no shading, no fur "
        "texture and no motion blur. Plain flat solid bright green background (#00FF00) everywhere: no "
        "ground, no shadow, no props, no text. Exact side view."
    ),
    clips={
        "walk": ("stand", "stand", 5, "The cat from the start image starts to walk in place, as if on a treadmill: it takes several big, clear, evenly paced strides with its four legs alternating and its tail swaying, then slows down and comes to a stop, standing still in exactly the same pose as at the start, facing right."),
        "run": ("stand", "stand", 5, "The cat from the start image starts to run: a quick, brief crouch of under half a second with the legs still visible and the tail kept up, a strong push-off from the hind legs, then a fast, bouncy gallop in place, as if on a treadmill, the four legs reaching far forward and back, the tail streaming behind as one continuous shape; several quick strides, then it brakes with its front paws planted, the hind legs coming under it, and stops, standing still in exactly the same pose as at the start, facing right."),
        "turn": ("stand", "stand-mirror", 4, "The cat from the start image turns around by walking a tight U-turn on the spot: it lifts and sets down each paw in small clear steps, the front legs stepping round first and the hind legs following, the head leading the turn, so that the body swings round step by step, never spinning or gliding on its paws. It ends standing still facing left in exactly the pose of the last frame."),
        "sit-down": ("stand", None, 4, "The cat from the start image sits down on the floor: the hind legs fold, the rump lowers to the ground, the front legs stay straight, the back becomes upright; it ends sitting upright and completely still, the tail curled around its feet, facing right."),
        "sit-idle": ("sit", "sit", 4, "The cat sits perfectly still and calm, breathing very gently: the chest rises and falls slightly, the tail tip twitches once, one ear flicks once; otherwise it does not move, and it ends in exactly the same pose as at the start."),
        "sit-lick": ("sit", "sit", 5, "The cat sits and licks its front paw: it lifts one front paw to its mouth and licks it several times with a small repeated movement of the head, then lowers the paw and sits still in exactly the same pose as at the start."),
        "lie-down": ("sit", None, 4, "The cat from the start image lies down on the floor: it lowers its chest and body to the ground, the front paws folded under it, the belly resting on the floor, the head held up, the tail curled along its body; it ends lying completely still, facing right."),
        "lie-idle": ("lie", "lie", 4, "The cat lies still on the floor, breathing slowly: the body rises and falls very slightly, the tail tip flicks once, one ear twitches once; otherwise it does not move, and it ends in exactly the same pose as at the start."),
    },
    node_from={"sit": "sit-down", "lie": "lie-down"},
    actions={
        "walk": dict(kind="gait", clip="walk", n=8),
        "run": dict(kind="gait", clip="run", n=8),
        "turn": dict(kind="oneshot", clip="turn", fps=12, seconds=1.2),
        "sit-down": dict(kind="oneshot", clip="sit-down", fps=10, seconds=1.4),
        "sit-idle": dict(kind="cycle", clip="sit-idle", n=12),
        "sit-lick": dict(kind="cycle", clip="sit-lick", n=30),
        "lie-down": dict(kind="oneshot", clip="lie-down", fps=10, seconds=1.4),
        "lie-idle": dict(kind="cycle", clip="lie-idle", n=12),
    },
    coats={
        "orange tabby": ("#8F4A12", "#D9822B", "#F3C48A"),
        "grey tabby": ("#4B5058", "#8A8F98", "#C9CDD3"),
        "black": ("#101012", "#2B2B30", "#55555E"),
        "cream": ("#B89A66", "#E8D3A9", "#F7ECD3"),
    },
    base="stand",
    mirror={"stand-mirror": "stand"},
    # A cat that stops to think stays on its feet: one still frame of the stand,
    # so resting does not always cost a sit-down and a stand-up.
    idle=("stand-idle", "stand"),
    reversals={"sit-down": "stand-up", "lie-down": "get-up"},
    # Ground speed each gait is played at, relative to the walk: a cat gallops a good
    # deal faster than it walks, and the clips do not come out that way on their own.
    gait_pace={"walk": 1.0, "run": 2.5},
    pace_ref="walk",
    transition_rate={"sit-down": 1.9, "stand-up": 1.9, "lie-down": 1.7, "get-up": 1.7, "turn": 1.3},
    stand_rows=30,  # the standing cat, tail included
    fit=("width", 0.5),
    preview_coat="orange tabby",
    notes={"turn": " It must read as the cat turning around in place to face the other way. After the "
                   "last frame the page mirrors the sprite, so the last frame must already face left."},
)

# The carrot keeps its colours on any coat, so it has tones of its own, told
# from the greys by hue. Its leaves are green: the key moves to magenta.
RABBIT = Species(
    noun="rabbit",
    atlas="rabbit",
    key=(255, 0, 255),
    key_hue=300,
    # Green carries most of the luminance, so the white outline's fringe on a
    # magenta key is darker than on green and falls under T_OUT: a lower floor
    # on saturation still calls it key. The greys stay far below it.
    key_sat=38,
    still_prompt=(
        "A single rabbit in exact side view facing right, sitting up on its haunches and holding one carrot "
        "in its two front paws in front of its chest: the hind legs folded under the body with the long hind "
        "feet flat on the ground, the back upright, the head up, two long ears standing straight up, a small "
        "round tail behind. The carrot is about as long as the rabbit's head, held at a slant, its pointed "
        "tip up at the rabbit's mouth and its leafy top below the paws. Flat vector illustration in exactly "
        "five flat colours and nothing else: medium grey #8A8A8A for the body; dark grey #4A4A4A for the "
        "inside of the ears and one small round eye; light grey #C4C4C4 for the muzzle, chest, belly, paws "
        "and tail; bright orange #F08020 for the carrot; leaf green #3C9A3C for the carrot's leaves. No nose "
        "detail, no whiskers, no pink, no outline other than a clean pure white #FFFFFF border about 6 pixels "
        "wide around the whole rabbit and carrot. No gradients, no shading, no texture. The whole rabbit is "
        "visible with wide margins. CRITICAL BACKGROUND: flat chroma-key magenta exactly #FF00FF, no "
        "gradient, no shadow, no ground line. No text."
    ),
    prop_prompt=(
        "A single carrot lying flat on its side in exact side view, horizontal, its pointed tip to the right "
        "and a small bunch of leaves at its left end. Flat vector illustration in exactly two flat colours and "
        "nothing else: bright orange #F08020 for the carrot and leaf green #3C9A3C for the leaves. No outline "
        "other than a clean pure white #FFFFFF border about 6 pixels wide around the whole carrot. No "
        "gradients, no shading, no texture, no ground. The whole carrot is visible with wide margins. "
        "CRITICAL BACKGROUND: flat chroma-key magenta exactly #FF00FF, no gradient, no shadow. No text."
    ),
    common=(
        " Static camera, no zoom, no pan, no cut. The rabbit stays on the same spot of the frame and keeps "
        "exactly its three flat grey tones, the carrot keeps its flat orange and green, both keep their white "
        "outline and flat vector style, with no shading, no fur texture and no motion blur. Plain flat solid "
        "bright magenta background (#FF00FF) everywhere: no ground, no shadow, no other props, no text. "
        "Exact side view."
    ),
    clips={
        "hold-idle": ("hold", "hold", 4, "The rabbit sits up holding its carrot perfectly still in its front paws: the carrot keeps exactly its length, angle and place from the first frame to the last. The rabbit only twitches its nose, blinks once and flicks one ear once; it does not bite, lower its head or move the carrot, and it ends in exactly the same pose as at the start."),
        "drop": ("hold", None, 4, "The carrot slips out of the rabbit's front paws: it falls to the floor, bounces off it and tumbles away to the right, out of the picture. The rabbit drops onto all four paws in a low crouch, looking after it, its ears up; it ends crouching completely still on all four paws, facing right, with no carrot anywhere in the picture."),
        "hop": ("crouch", "crouch", 5, "The rabbit from the start image starts to hop in place, as if on a treadmill: several quick, even bunny hops, the long hind legs pushing off together and the front paws landing first, then it slows down and stops, crouching still on all four paws in exactly the same pose as at the start, facing right."),
        "pick-up": ("fetch", "hold", 4, "The rabbit stretches its neck down to the carrot lying on the floor in front of it, picks it up with its mouth, sits up on its haunches and takes it in its two front paws, ending sitting up holding the carrot in exactly the pose of the last frame."),
        "eat": ("hold", "crouch", 5, "The rabbit eats its carrot: it munches it quickly from the tip down with small fast bites, the carrot getting shorter and shorter until it is completely gone, leaves included; then it drops onto all four paws and ends crouching still in exactly the pose of the last frame, with no carrot left."),
        "find": ("crouch", "hold", 5, "The rabbit lowers its head to the floor and sniffs, then digs fast with both front paws in several big, clear scratching strokes; the leafy top of a carrot shows at the floor, the rabbit bites the leaves and pulls the whole carrot up out of the floor with its mouth, then sits up on its haunches and takes it in its two front paws, ending in exactly the pose of the last frame."),
        "turn": ("crouch", "crouch-mirror", 4, "The rabbit from the start image turns around on the spot with small hops: the front paws step round first and the hind legs follow, the head leading the turn, the body swinging round hop by hop, never spinning or gliding. It ends crouching still facing left in exactly the pose of the last frame."),
    },
    node_from={"crouch": "drop"},
    actions={
        "hold-idle": dict(kind="cycle", clip="hold-idle", n=12),
        "drop": dict(kind="oneshot", clip="drop", fps=12, seconds=1.5),
        "hop": dict(kind="gait", clip="hop", n=8),
        "pick-up": dict(kind="oneshot", clip="pick-up", fps=12, seconds=1.5),
        "eat": dict(kind="oneshot", clip="eat", fps=10, seconds=2.5),
        "find": dict(kind="oneshot", clip="find", fps=10, seconds=2.0),
        "turn": dict(kind="oneshot", clip="turn", fps=12, seconds=1.2),
    },
    coats={
        "wild brown": ("#5E4330", "#9C7A5B", "#D8C4AE"),
        "grey": ("#4E4F55", "#8D8E94", "#CDCED2"),
        "white": ("#A9A49C", "#EFECE6", "#FFFFFF"),
    },
    base="hold",
    mirror={"crouch-mirror": "crouch"},
    # The rabbit waits on all fours for its carrot to come to rest.
    idle=("crouch-idle", "crouch"),
    reversals={},
    gait_pace={"hop": 1.0},
    pace_ref="hop",
    transition_rate={"drop": 1.2, "pick-up": 1.3, "find": 1.2, "turn": 1.3},
    stand_rows=28,  # sitting up with its carrot, ears included
    # Sitting up, a rabbit is taller than it is long: fit its height, or the
    # ears would leave the canvas.
    fit=("height", 0.45),
    preview_coat="wild brown",
    hues={"carrot": (5, 50), "leaf": (70, 170)},
    paints={"carrot": "#F08020", "leaf": "#3C9A3C"},
    prop="carrot",
    composites={"fetch": "crouch"},
    releases=("drop",),
    grabs=("pick-up",),
    pose_word="crouching",
    page_note=(
        "The rabbit as the page plays it, for a while: it sits up holding its carrot, drops it, the carrot "
        "tumbles away and comes to rest on the floor, the rabbit hops after it, picks it up, eats it, digs up "
        "a new one and starts again (it may turn round first). Does each step read as that? Does the "
        "carrot's fall, bounce and roll look physical? Does the rabbit pick the carrot up where it lies, with "
        "no jump of the rabbit or of the carrot when the carrot changes from the page's drawing to the "
        "rabbit's paws and back?"
    ),
    notes={
        "drop": " The carrot leaves the rabbit's paws part-way through; from then on the page draws the "
                "carrot itself, tumbling away, so the later frames rightly show no carrot.",
        "pick-up": " The carrot lies on the floor in front of the rabbit, drawn by the page, until the "
                   "rabbit takes it; the frames show it only from then on.",
        "turn": " It must read as the rabbit turning around in place to face the other way. After the "
                "last frame the page mirrors the sprite, so the last frame must already face left.",
        "carrot-tumble": " This is the carrot alone, tumbling end over end through the air; the page "
                         "moves it along a bouncing path, the frames only turn it.",
    },
)

SPECIES = {"cat": CAT, "rabbit": RABBIT}
SP: Species = CAT  # the animal this run makes; main() sets it before any command


# ---------------------------------------------------------------- HTTP


def call(key: str, method: str, path: str, body: dict | None = None):
    req = urllib.request.Request(
        path if path.startswith("http") else API + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=300) as resp:
        raw = resp.read()
        return json.loads(raw) if resp.headers.get_content_type() == "application/json" else raw


def data_url(img: Image.Image) -> str:
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


# ---------------------------------------------------------------- masks and geometry


def hsv_of(rgb: np.ndarray) -> np.ndarray:
    """Hue in degrees, saturation and value in PIL's 0-255."""
    hsv = np.asarray(Image.fromarray(rgb).convert("HSV")).astype(float)
    hsv[..., 0] *= 360 / 255
    return hsv


def chroma(rgb: np.ndarray) -> np.ndarray:
    hsv = hsv_of(rgb)
    off = np.abs((hsv[..., 0] - SP.key_hue + 180) % 360 - 180)  # degrees from the key's hue, either way round
    return (off <= 22) & (hsv[..., 1] >= SP.key_sat) & (hsv[..., 2] >= 77)


def hued(rgb: np.ndarray) -> list[np.ndarray]:
    """One mask per fixed tone: the pixels saturated enough in its hue range.
    Empty for an animal without a prop, whose every pixel is a coat grey."""
    if not SP.hues:
        return []
    hsv = hsv_of(rgb)
    strong = (hsv[..., 1] >= HUE_SAT) & (hsv[..., 2] >= 77)
    return [strong & (hsv[..., 0] >= lo) & (hsv[..., 0] <= hi) for lo, hi in SP.hues.values()]


def largest(mask: np.ndarray) -> np.ndarray:
    lab, n = ndimage.label(mask, structure=np.ones((3, 3)))
    if n == 0:
        return mask
    sizes = ndimage.sum(mask, lab, range(1, n + 1))
    return lab == 1 + int(np.argmax(sizes))


def lum(rgb: np.ndarray) -> np.ndarray:
    a = rgb.astype(float)
    return 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2]


def normalize(img: Image.Image) -> Image.Image:
    """Exact key everywhere but the animal (fill + outline). A prop lying apart
    from it, with its own outline, is another piece and goes too."""
    a = np.asarray(img.convert("RGB")).copy()
    a[~largest(~chroma(a))] = SP.key
    return Image.fromarray(a)


def fill_mask(rgb: np.ndarray) -> np.ndarray:
    """The animal's own tones, outline and key removed, largest piece."""
    return largest(~chroma(rgb) & (lum(rgb) < T_OUT))


def make_canvas(still: Image.Image) -> Image.Image:
    """Square canvas: the animal at its share of the width (cat: 50 %) or of the
    height, feet at 80 %, room for the stride (0.15 of its height in front, 0.25
    behind: sprite-gen GAIT_ROOM)."""
    a = np.asarray(still.convert("RGB"))
    ys, xs = np.nonzero(largest(~chroma(a)))
    cat = still.crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
    side, share = SP.fit
    if side == "width":
        w = round(SIDE * share)
        h = round(cat.height * w / cat.width)
    else:
        h = round(SIDE * share)
        w = round(cat.width * h / cat.height)
    cat = cat.resize((w, h), Image.LANCZOS)
    canvas = Image.new("RGB", (SIDE, SIDE), SP.key)
    x = round(0.25 * h + (SIDE - w - 0.4 * h) / 2)
    canvas.paste(cat, (x, round(SIDE * 0.8) - h))
    return normalize(canvas)


def mirror_about(img: Image.Image, cx: float) -> Image.Image:
    """Mirror about the vertical line x = cx, keeping the canvas size."""
    flipped = ImageOps.mirror(img)
    out = Image.new("RGB", img.size, SP.key)
    out.paste(flipped, (round(2 * cx - img.width), 0))
    return out


def geometry(stand: Image.Image) -> dict:
    """Grid placement and tone thresholds, from the base still. The greys'
    thresholds come from the coat alone: a prop's colours are told by hue."""
    a = np.asarray(stand)
    fill = fill_mask(a)
    ys, xs = np.nonzero(fill)
    cell = (ys.max() + 1 - ys.min()) / SP.stand_rows
    inner = ndimage.binary_erosion(fill, iterations=2)
    for m in hued(a):
        inner &= ~m
    v = lum(a)[inner]
    centres = np.array([70.0, 138.0, 196.0])
    for _ in range(30):
        near = np.abs(v[:, None] - centres[None]).argmin(1)
        centres = np.array([v[near == i].mean() if (near == i).any() else centres[i] for i in range(3)])
    return dict(cx=float((xs.min() + xs.max() + 1) / 2), floor=float(ys.max() + 1), cell=float(cell),
                centres=[round(float(c), 1) for c in centres],
                bounds=[round(float((centres[0] + centres[1]) / 2), 1), round(float((centres[1] + centres[2]) / 2), 1)])


def box(g: dict) -> tuple[float, float, float, float]:
    half = COLS * g["cell"] / 2
    return (g["cx"] - half, g["floor"] - ROWS * g["cell"], g["cx"] + half, g["floor"])


def area(mask: np.ndarray, g: dict) -> np.ndarray:
    return np.asarray(Image.fromarray(mask.astype(np.float32), "F").resize((COLS, ROWS), Image.BOX, box=box(g)))


def classify(rgb: np.ndarray, g: dict) -> np.ndarray:
    """One frame -> (ROWS, COLS) int8: -1 empty, else tone index. Coverage comes
    from the whole animal; the tone vote from its eroded interior, so the white
    outline blended into the edge never reads as the light tone. A thin part
    (the tail) covers too little of each cell to pass COVER and breaks into
    dashes: a cell at a third of COVER is kept when it touches the animal. A
    prop's pixels vote for its own tones, every other pixel for a grey."""
    fill = fill_mask(rgb)
    inner = ndimage.binary_erosion(fill, iterations=2)
    v = lum(rgb)
    b1, b2 = g["bounds"]
    props = hued(rgb)
    grey = ~np.logical_or.reduce(props) if props else np.ones_like(fill)
    cover = area(fill, g)
    bands = (v < b1, (v >= b1) & (v < b2), v >= b2)
    votes = np.stack([area(inner & grey & m, g) for m in bands] + [area(inner & m, g) for m in props])
    tone = np.where(votes.sum(0) > 0, votes.argmax(0), 1)
    on = cover >= COVER
    for _ in range(2):  # a gap of up to two weak cells in a row
        on |= (cover >= COVER / 3) & ndimage.binary_dilation(on, structure=np.ones((3, 3)))
    return np.where(on, tone, -1).astype(np.int8)


def drop_isolated(grid: np.ndarray) -> np.ndarray:
    on = grid >= 0
    pad = np.pad(on, 1)
    nb = sum(np.roll(np.roll(pad, dy, 0), dx, 1) for dy in (-1, 0, 1) for dx in (-1, 0, 1) if dy or dx)[1:-1, 1:-1]
    return np.where(on & (nb > 0), grid, -1).astype(np.int8)


def vote(stack: list[np.ndarray]) -> np.ndarray:
    """Majority over neighbouring frames: removes single-frame flicker."""
    st = np.stack(stack)
    on = (st >= 0).sum(0) >= (len(stack) // 2 + 1)
    counts = np.stack([(st == t).sum(0) for t in range(len(SP.tones))])
    return drop_isolated(np.where(on, counts.argmax(0), -1).astype(np.int8))


def diff(a: np.ndarray, b: np.ndarray) -> float:
    union = ((a >= 0) | (b >= 0)).sum()
    return float((a != b).sum() / max(1, union))


# ---------------------------------------------------------------- the prop (the rabbit's carrot)

TUMBLE_FRAMES = 8  # the carrot's turn through the air, one frame per 45 degrees
PROP_GAP = 1.5  # cells between the animal's front and the prop lying before it: never one piece


def prop_mask(rgb: np.ndarray) -> np.ndarray:
    """Pixels of the prop's own colours, wherever they are."""
    return np.logical_or.reduce(hued(rgb))


def prop_cells(grid: np.ndarray) -> np.ndarray:
    return grid >= len(COAT_TONES)


def prop_length(still: Image.Image) -> float:
    """The prop's length in the still, video px: its extent along its own long
    axis. A paw across its middle hides pixels, not its two ends."""
    ys, xs = np.nonzero(prop_mask(np.asarray(still)))
    if len(xs) < 50:
        raise RuntimeError(f"the {SP.noun} still shows no {'/'.join(SP.hues)}: pick another candidate")
    pts = np.stack([xs, ys], 1).astype(float)
    pts -= pts.mean(0)
    axis = np.linalg.svd(pts, full_matrices=False)[2][0]
    proj = pts @ axis
    return float(proj.max() - proj.min())


def make_prop(cand: Image.Image, length: float) -> Image.Image:
    """The prop candidate cut to itself (fill and outline), scaled so its own
    colours span `length` px end to end, as it lies: horizontally."""
    a = np.asarray(normalize(cand))
    ys, xs = np.nonzero(~chroma(a))
    img = Image.fromarray(a).crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
    pxs = np.nonzero(prop_mask(np.asarray(img)).any(0))[0]
    scale = length / (pxs.max() + 1 - pxs.min())
    return normalize(img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS))


def place_prop(base: Image.Image, prop: Image.Image, g: dict) -> tuple[Image.Image, tuple[float, float]]:
    """`base` with the prop lying on the floor just ahead of the animal's front
    paws, clear of the animal so the two stay apart (a lowered head may reach
    over it), inside the cell; and the prop's centre, video px."""
    a = np.asarray(base)
    p = np.asarray(prop)
    fill_rows = np.nonzero(fill_mask(p).any(1))[0]
    y = round(g["floor"]) - int(fill_rows.max() + 1)
    gap = round(PROP_GAP * g["cell"])
    band = largest(~chroma(a))[max(0, y - gap) : y + prop.height + gap]
    x = int(np.nonzero(band.any(0))[0].max()) + 1 + gap
    if x + prop.width > box(g)[2]:
        raise RuntimeError(f"the {SP.prop} lying before {SP.noun} leaves the cell: a shorter {SP.prop} or another pose")
    out = base.copy()
    out.paste(prop, (x, y), Image.fromarray(((~chroma(p)) * 255).astype(np.uint8), "L"))
    return out, (x + prop.width / 2, y + prop.height / 2)


def prop_canvas(prop: Image.Image, centre: tuple[float, float], angle: float = 0.0) -> np.ndarray:
    """The prop alone, turned `angle` degrees anticlockwise about its centre,
    with that centre at `centre`."""
    im = prop if angle == 0 else normalize(prop.rotate(angle, Image.BICUBIC, expand=True, fillcolor=SP.key))
    canvas = Image.new("RGB", (SIDE, SIDE), SP.key)
    canvas.paste(im, (round(centre[0] - im.width / 2), round(centre[1] - im.height / 2)))
    return np.asarray(normalize(canvas))


def leaf_angle(grid: np.ndarray) -> float | None:
    """Which way the carrot's leaves point from its middle, degrees anticlockwise
    from the right (rows run downward); None with no leaves to see."""
    prop = prop_cells(grid)
    leaf = grid == SP.tones.index("leaf")
    if not leaf.any() or not prop.any():
        return None
    py, px = np.nonzero(prop)
    ly, lx = np.nonzero(leaf)
    return float(np.degrees(np.arctan2(-(ly.mean() - py.mean()), lx.mean() - px.mean())))


def centre_of(cells: np.ndarray) -> list[float]:
    ys, xs = np.nonzero(cells)
    return [round(float(xs.mean() + 0.5), 2), round(float(ys.mean() + 0.5), 2)]


def without_prop(grid: np.ndarray) -> np.ndarray:
    """The animal alone: the prop's cells emptied, a hole it leaves inside the
    body filled with the body tone (the carrot was in front of the chest)."""
    body = (grid >= 0) & ~prop_cells(grid)
    out = np.where(body, grid, -1).astype(np.int8)
    holes = ndimage.binary_fill_holes(body) & ~body
    out[holes] = COAT_TONES.index("body")
    return drop_isolated(out)


def prop_rows(out: Path, g: dict) -> dict:
    """The carrot's own rows, cut from its still exactly where the pick-up
    finds it: `rest` lies on the floor in the rabbit's cell, `tumble` turns
    about the same centre, raised a whole number of cells so every turn clears
    the floor and its first frame is `rest` moved up, pixel for pixel."""
    prop = Image.open(out / "prop.png").convert("RGB")
    centre = tuple(json.loads((out / "prop.json").read_text())["centre"])
    rest = drop_isolated(classify(prop_canvas(prop, centre), g))
    pivot = [(centre[0] - box(g)[0]) / g["cell"], (centre[1] - box(g)[1]) / g["cell"]]
    reach = np.hypot(prop.width, prop.height) / 2 / g["cell"]
    up = max(0, int(np.ceil(pivot[1] + reach - ROWS)))
    if pivot[1] - up - reach < 0:
        raise RuntimeError("the carrot is too long to turn inside one cell")
    gt = dict(g, floor=g["floor"] + up * g["cell"])
    if box(gt)[3] > SIDE:
        raise RuntimeError("the raised cell leaves the canvas")
    tumble = [drop_isolated(classify(prop_canvas(prop, centre, 360 * k / TUMBLE_FRAMES), gt))
              for k in range(TUMBLE_FRAMES)]

    def low(grid: np.ndarray, y: float) -> float:
        """Cells from the centre down to the bottom of the lowest carrot cell:
        how far above the floor the centre must stay for this frame."""
        return round(float(np.nonzero((grid >= 0).any(1))[0].max() + 1 - y), 2)

    return dict(rest=rest, tumble=tumble, pivot=[round(pivot[0], 2), round(pivot[1], 2)],
                tumble_pivot=[round(pivot[0], 2), round(pivot[1] - up, 2)],
                rest_low=low(rest, pivot[1]), tumble_low=[low(t, pivot[1] - up) for t in tumble])


def cut_release(frames: list[np.ndarray], held: int, tumble: list[np.ndarray]) -> tuple[list[np.ndarray], dict]:
    """The frame from which the carrot is no longer in the rabbit's paws, where
    it was just before (its centre, cell px) and the tumble frame that matches
    its turn then. From that frame on the page draws the carrot; any of it left
    in the rabbit's frames (a carrot passing in front of the body) goes."""
    counts = [int(prop_cells(f).sum()) for f in frames]
    r = next((i for i in range(1, len(frames)) if all(c < 0.25 * held for c in counts[i:])), None)
    if r is None:
        raise RuntimeError(f"the carrot never leaves the rabbit in the drop (cells per frame {counts}): regenerate it")
    before = frames[r - 1]
    want = leaf_angle(before)
    turn = 0
    if want is not None:
        gaps = [abs((leaf_angle(t) - want + 180) % 360 - 180) if leaf_angle(t) is not None else 360 for t in tumble]
        turn = int(np.argmin(gaps))
    cut = frames[:r] + [without_prop(f) for f in frames[r:]]
    return cut, dict(frame=r, pivot=centre_of(prop_cells(before)), turn=turn)


def cut_grab(frames: list[np.ndarray], held: int) -> tuple[list[np.ndarray], int]:
    """The frame from which the rabbit has its carrot back: until then the page
    draws it lying on the floor, and the rabbit's frames hold none of it."""
    counts = [int(prop_cells(f).sum()) for f in frames]
    k = next((i for i in range(len(frames)) if counts[i] >= 0.5 * held and all(c >= 0.25 * held for c in counts[i:])), None)
    if k is None:
        raise RuntimeError(f"the rabbit never holds the carrot in the pick-up (cells per frame {counts}): regenerate it")
    return [without_prop(f) for f in frames[:k]] + frames[k:], k


# ---------------------------------------------------------------- video


def read_frames(clip: Path) -> list[np.ndarray]:
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["ffmpeg", "-v", "error", "-i", str(clip), f"{tmp}/f_%04d.png"], check=True)
        files = sorted(Path(tmp).glob("f_*.png"), key=lambda p: int(re.search(r"(\d+)", p.stem).group(1)))
        return [np.asarray(Image.open(f).convert("RGB")) for f in files]


def submit(key: str, name: str, nodes: dict[str, Image.Image], seed: int) -> str:
    first, last, seconds, prompt = SP.clips[name]
    frames = [{"type": "image_url", "image_url": {"url": data_url(nodes[first])}, "frame_type": "first_frame"}]
    if last:
        frames.append({"type": "image_url", "image_url": {"url": data_url(nodes[last])}, "frame_type": "last_frame"})
    job = call(key, "POST", "/videos", {
        "model": VIDEO_MODEL, "prompt": prompt + SP.common, "duration": seconds, "size": f"{SIDE}x{SIDE}",
        "seed": seed, "generate_audio": False, "frame_images": frames,
    })
    return job["id"]


def collect(key: str, jobs: dict[str, str], dest: Path, limit: float = 480) -> dict[str, float]:
    """Poll every job until done or `limit` seconds pass; write the mp4s;
    return cost per clip. A job left past the limit is abandoned (a later run
    resubmits it with another seed); clips normally take about 150 s."""
    cost, pending, t0 = {}, dict(jobs), time.time()
    while pending and time.time() - t0 < limit:
        time.sleep(10)
        for name, jid in list(pending.items()):
            try:
                state = call(key, "GET", f"/videos/{jid}")
                if state["status"] == "completed":
                    (dest / f"{name}.mp4").write_bytes(call(key, "GET", f"/videos/{jid}/content?index=0"))
            except OSError as e:  # URLError, HTTPError, timeout: one bad poll must not lose the wave
                print(f"  {name}: poll failed ({e}), retrying", file=sys.stderr)
                continue
            if state["status"] == "completed":
                cost[name] = float((state.get("usage") or {}).get("cost") or 0)
                del pending[name]
                print(f"  {name}: done ${cost[name]:.3f}", flush=True)
            elif state["status"] in ("failed", "cancelled", "expired"):
                print(f"  {name}: {state['status']} {state.get('error')}", file=sys.stderr)
                del pending[name]
    for name, jid in pending.items():
        # Still billing upstream even though we stop waiting: charge the estimate.
        print(f"  {name}: still {jid} after {limit:.0f}s, abandoned", file=sys.stderr)
        cost[name] = 0.104 * SP.clips[name][2]
    return cost


# ---------------------------------------------------------------- cutting


def grids_of(frames: list[np.ndarray], g: dict) -> list[np.ndarray]:
    raw = [drop_isolated(classify(f, g)) for f in frames]
    n = len(raw)
    return [vote([raw[max(0, i - 1)], raw[i], raw[min(n - 1, i + 1)]]) for i in range(n)]


def find_gait(gr: list[np.ndarray]) -> dict:
    """Steady region of the clip, then the loop inside it: seam over the window's
    own motion, and the grid one whole number of periods later must match too, so
    the outro can start there."""
    n = len(gr)
    step = np.array([diff(gr[i], gr[i + 1]) for i in range(n - 1)])
    smooth = np.convolve(step, np.ones(5) / 5, mode="same")
    med = float(np.median(smooth[n // 4 : 3 * n // 4]))
    active = smooth > 0.5 * med
    best_run, run_start = (0, 0), None
    for i, v in enumerate(list(active) + [False]):
        if v and run_start is None:
            run_start = i
        if not v and run_start is not None:
            if i - run_start > best_run[1] - best_run[0]:
                best_run = (run_start, i)
            run_start = None
    a, b = best_run
    pmin, pmax = max(4, round(0.3 * VIDEO_FPS)), round(1.6 * VIDEO_FPS)
    per_p = {}
    for p in range(pmin, pmax + 1):
        for s in range(a, b - p + 1):
            k = (b - s) // p
            if k < 1:
                continue
            base = float(step[s : s + p].mean())
            if base <= 0.3 * med:
                continue
            score = max(diff(gr[s], gr[s + p]) / base, diff(gr[s], gr[s + k * p]) / base)
            if p not in per_p or score < per_p[p][0]:
                per_p[p] = (score, s, k)
    if not per_p:
        raise RuntimeError("no steady gait in the clip")
    best = min(v[0] for v in per_p.values())
    p = min(q for q, v in per_p.items() if v[0] <= best * 1.25)
    score, s, k = per_p[p]
    return dict(period=p, start=s, k=k, end=s + k * p, steady=[a, b], ratio=round(score, 3), seconds=round(p / VIDEO_FPS, 3))


MAX_RUNUP = 3  # periods of run-up a gait keeps before its loop; a longer one is spliced


def splice_runup(gr: list[np.ndarray], lp: dict) -> tuple[int, int] | None:
    """Where to shorten the run-up of a clip that settles into its loop late.
    The page plays a gait's whole run-up every time it sets off, so a run-up of
    many strides makes every trip at least that long (the rabbit's hop: seven
    hops before the loop, most of a strip to chase a carrot). Past MAX_RUNUP
    periods, the first strides join the last at the two frames, a stride or
    more apart, that match as well as the loop's own seam, as far apart as
    possible. Returns (last frame before the cut, first frame after it), or
    None when the run-up is short enough or no pair matches."""
    s, p, a = lp["start"], lp["period"], lp["steady"][0]
    if s - a <= MAX_RUNUP * p:
        return None
    base = float(np.mean([diff(gr[i], gr[i + 1]) for i in range(s, s + p)]))
    limit = 1.25 * lp["ratio"]
    pairs = []
    for i in range(a, min(a + 2 * p, s)):
        for j in range(i + p, s):
            r = diff(gr[i], gr[j]) / base
            if r <= limit:
                pairs.append((j - i, -r, i, j))
    if not pairs:
        return None
    _, _, i, j = max(pairs)
    return i, j


def stance_speed(masks: list[np.ndarray], lo: int, hi: int, max_lag: int = 8) -> float:
    """Floor speed under the cat over frames lo..hi, in video px per video frame.

    The clips run in place, so the ground drifts backward under the cat at the
    speed the page must add. Only a paw on the floor shows that drift, and in a
    gallop both are airborne most frames: match contacts across up to `max_lag`
    frames instead of one, and take the median over every pair, so a lift-off
    between the two frames does not throw the estimate."""
    floor = int(np.median([np.nonzero(m.any(1))[0].max() for m in masks if m.any()]))
    contacts = []
    for m in masks:
        lab, n = ndimage.label(m[floor - 2 : floor + 1].any(0))
        contacts.append([float(np.nonzero(lab == j + 1)[0].mean()) for j in range(n) if (lab == j + 1).sum() >= 2])
    drift = []
    for i in range(lo, hi):
        for lag in range(1, max_lag + 1):
            if i + lag >= len(contacts):
                break
            for p in contacts[i]:
                if contacts[i + lag]:
                    q = min(contacts[i + lag], key=lambda c: abs(c - p))
                    if min(contacts[i], key=lambda c: abs(c - q)) != p:
                        continue  # q is nearer another contact: a different paw
                    if abs(p - q) > PAW_SPACING:
                        continue  # farther than one paw's reach: another paw, not this one
                    d = (p - q) / lag
                    if 2 <= d <= 60:  # slower is standing, faster is another paw
                        drift.append(d)
    return float(np.median(drift)) if len(drift) >= 3 else 0.0


PLANTED = 0.9  # share of floor cells two frames have in common when no paw has moved between them


def row_steps(grids: list[np.ndarray], loop_step: float, intro: bool) -> list[float]:
    """Sprite px the page moves the cat after each frame of a run-up or a
    braking row, read off the frames themselves so a planted paw stays put:
    a frame that leads into a stride travels the loop's step (the same
    sprites at the same cadence, so the same ground), a frame of the launch
    or the landing travels what its planted paw shows, a frame whose sprite
    does not change travels nothing. The stride region is the part next to
    the loop: from the first flight or full-stride pair on in a run-up, up to
    the last one in a braking."""

    def floor_cells(g: np.ndarray) -> np.ndarray:
        return (g >= 0)[-2:].any(0)

    def contacts(g: np.ndarray) -> list[float] | None:
        on = floor_cells(g)
        if not on.any():
            return None  # airborne: nothing on the floor rows
        lab, n = ndimage.label(on)
        return [float(np.nonzero(lab == j + 1)[0].mean()) for j in range(n)]

    def travelled(a: np.ndarray, b: np.ndarray) -> float | None:
        """Floor px the body moved between two frames, from the paws planted in
        both (a planted paw drifts backward by what the body travels), None
        when none is."""
        if diff(a, b) < 0.04:
            return 0.0
        pa, pb = contacts(a), contacts(b)
        if not pa or not pb:
            return None
        ds = []
        for p in pa:
            q = min(pb, key=lambda c: abs(c - p))
            if min(pa, key=lambda c: abs(c - q)) != p:
                continue  # q is nearer another paw
            if 0 <= p - q <= 1.5 * loop_step:
                ds.append(p - q)
        if ds:
            return float(np.median(ds))
        # A patch that shrinks or splits as a crouch shifts its weight moves its
        # centre forward, which no planted paw does. That is not a stride while
        # the paws keep to the same floor.
        fa, fb = floor_cells(a), floor_cells(b)
        kept = (fa & fb).sum() / min(fa.sum(), fb.sum())
        return 0.0 if kept >= PLANTED else None

    d = [travelled(a, b) for a, b in zip(grids, grids[1:])] + [0.0]
    stride = [v is None or v >= 0.8 * loop_step for v in d[:-1]] + [False]
    if intro:
        k = next((i for i, s in enumerate(stride) if s), len(d))
        return [round(loop_step if i >= k else (v or 0.0), 2) for i, v in enumerate(d)]
    k = max((i for i, s in enumerate(stride) if s), default=-1)
    return [round(loop_step if i <= k else (v or 0.0), 2) for i, v in enumerate(d)]


def travel(speed: float, n: int, tick: float, cell: float) -> list[float]:
    """Sprite px to move after each of `n` frames sampled `tick` video frames
    apart, for a floor speed in video px per video frame."""
    return [round(max(0.0, speed) * tick / cell, 2)] * n


def cut_gait(gr: list[np.ndarray], n: int, stand: np.ndarray, masks: list[np.ndarray], cell: float) -> dict:
    lp = find_gait(gr)
    s, p, e = lp["start"], lp["period"], lp["end"]
    tick = p / n
    loop_idx = [round(s + i * tick) for i in range(n)]
    # The run-up is sampled back from the loop's start, on a timeline where
    # frame `after` follows frame `before` directly when the run-up is spliced.
    cut = splice_runup(gr, lp)
    if cut:
        lp["runup_cut"] = list(cut)
    before, after = cut or (0, 0)
    real = lambda v: v if v >= after else v - (after - before)
    intro_idx, v = [], s - tick
    while real(v) >= 0:
        intro_idx.append(round(real(v)))
        v -= tick
    intro_idx.reverse()
    outro_idx, j = [], 0
    while e + j * tick < len(gr) - 1 - tick / 2:
        outro_idx.append(round(e + j * tick))
        j += 1
    # The clip stands still before the gait starts and after it stops: keep
    # one still frame at each end, not a second of them. "Still" is judged
    # against the neighbouring frame, not the canonical stand: a clip's own
    # standing pose may differ from the still by more than the threshold.
    while len(intro_idx) > 1 and diff(gr[intro_idx[0]], gr[intro_idx[1]]) < 0.04:
        intro_idx.pop(0)
    while len(outro_idx) > 1 and diff(gr[outro_idx[-2]], gr[outro_idx[-1]]) < 0.04:
        outro_idx.pop()
    intro = [stand] + [gr[i] for i in intro_idx[1:]] if intro_idx else [stand]
    outro = [gr[i] for i in outro_idx[:-1]] + [stand] if outro_idx else [stand]
    # The loop's floor speed, from the paws planted over its own frames.
    loop_speed = stance_speed(masks, s, e)
    if loop_speed <= 0:
        # A loop with no measurable floor speed would ship a cat that treads in
        # place; that is a bad clip (or a bad floor line), not a slow cat.
        raise RuntimeError(f"no planted-paw drift found in the loop (frames {s}-{e}): regenerate the clip")
    # The loop is periodic and carries one speed. The ends are read off their
    # own rows: a frame leading into a stride travels the loop's step, the
    # launch and the landing travel what their planted paws show, a held pose
    # travels nothing (see row_steps). The last frame of a braking is the
    # stand: nothing moves after it.
    loop_steps = travel(loop_speed, n, tick, cell)
    steps = dict(
        intro=row_steps(intro, loop_steps[0], intro=True),
        loop=loop_steps,
        outro=row_steps(outro, loop_steps[0], intro=False)[:-1] + [0.0],
    )
    fps = round(VIDEO_FPS * n / p, 2)
    return dict(intro=intro, loop=[gr[i % len(gr)] for i in loop_idx], outro=outro, fps=fps, info=lp, steps=steps)


def cut_oneshot(gr: list[np.ndarray], fps: float, seconds: float, first: np.ndarray, last: np.ndarray) -> dict:
    """Motion window = from the last frame still at the start pose to the first
    frame already at the end pose, sampled to play in at most `seconds` at `fps`
    (video models act slowly; a footer cat should not)."""
    n = len(gr)
    lo = 0
    while lo < n - 2 and diff(gr[lo + 1], first) < 0.08:
        lo += 1
    hi = n - 1
    while hi > lo + 2 and diff(gr[hi - 1], last) < 0.08:
        hi -= 1
    count = int(np.clip(round(min((hi - lo) / VIDEO_FPS, seconds) * fps), 6, 30))
    idx = [round(lo + i * (hi - lo) / (count - 1)) for i in range(count)]
    frames = [gr[i] for i in idx]
    frames[0], frames[-1] = first, last
    return dict(frames=frames, fps=fps, info=dict(window=[lo, hi], seconds=round((hi - lo) / VIDEO_FPS, 2)))


def cut_cycle(gr: list[np.ndarray], n: int, node: np.ndarray, seconds: float) -> dict:
    idx = [round(i * (len(gr) - 1) / n) for i in range(n)]
    frames = [gr[i] for i in idx]
    frames[0] = node
    return dict(frames=frames, fps=round(n / seconds, 2), info=dict(seconds=seconds))


# ---------------------------------------------------------------- atlas


def runs(mask: np.ndarray):
    for y in range(mask.shape[0]):
        x = 0
        while x < mask.shape[1]:
            if mask[y, x]:
                x0 = x
                while x < mask.shape[1] and mask[y, x]:
                    x += 1
                yield x0, y, x - x0
            else:
                x += 1


# Empty border around each cell: without it, mask scaling bleeds a neighbour's
# edge pixels (the row above's feet) into the frame being shown.
GUTTER = 1
PITCH_X, PITCH_Y = COLS + 2 * GUTTER, ROWS + 2 * GUTTER


def write_atlas(rows: list[tuple[str, list[np.ndarray]]], out: Path) -> tuple[int, int]:
    width, height = max(len(f) for _, f in rows) * PITCH_X, len(rows) * PITCH_Y
    for t, name in enumerate(SP.tones):
        d = []
        for r, (_, frames) in enumerate(rows):
            for c, g in enumerate(frames):
                ox, oy = c * PITCH_X + GUTTER, r * PITCH_Y + GUTTER
                d += [f"M{ox + x} {oy + y}h{w}v1h-{w}z" for x, y, w in runs(g == t)]
        (out / f"{SP.atlas}-{name}.svg").write_text(
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" '
            f'shape-rendering="crispEdges"><path fill="#fff" d="{"".join(d)}"/></svg>\n')
    return width, height


def render(frames: list[np.ndarray], coat: tuple[str, str, str], scale: int = 4) -> list[Image.Image]:
    """The frames painted in `coat`, a fixed tone in its own paint."""
    pal = [tuple(int(c[i : i + 2], 16) for i in (1, 3, 5)) + (255,) for c in (*coat, *SP.paints.values())]
    out = []
    for g in frames:
        rgba = np.zeros((ROWS, COLS, 4), np.uint8)
        for t in range(len(pal)):
            rgba[g == t] = pal[t]
        out.append(Image.fromarray(rgba, "RGBA").resize((COLS * scale, ROWS * scale), Image.NEAREST))
    return out


def preview(rows: list[tuple[str, list[np.ndarray]]], out: Path) -> None:
    coat = SP.coats[SP.preview_coat]
    scale = 3
    width = max(len(f) for _, f in rows) * COLS * scale
    sheet = Image.new("RGBA", (width, len(rows) * ROWS * scale), (245, 245, 245, 255))
    for r, (_, frames) in enumerate(rows):
        for c, im in enumerate(render(frames, coat, scale)):
            sheet.alpha_composite(im, (c * COLS * scale, r * ROWS * scale))
    sheet.convert("RGB").save(out)


# ---------------------------------------------------------------- commands


def need_key() -> str:
    key = os.environ.get("OPENROUTER_API_KEY")
    if not key:
        sys.exit('OPENROUTER_API_KEY is not set: export OPENROUTER_API_KEY=<your OpenRouter API key>')
    return key


def generate_still(key: str, prompt: str, dest: Path) -> float:
    res = call(key, "POST", "/images", {"model": STILL_MODEL, "prompt": prompt, "n": 1, "aspect_ratio": "1:1", "resolution": "1K"})
    Image.open(io.BytesIO(base64.b64decode(res["data"][0]["b64_json"]))).convert("RGB").save(dest)
    return float((res.get("usage") or {}).get("cost") or 0)


def cmd_stand(args) -> None:
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    if args.prop and not SP.prop_prompt:
        sys.exit(f"the {SP.noun} has no prop")
    if args.prop and args.use is not None:
        # The carrot's size is the one in the rabbit's paws: the pick-up and the
        # tumble show this image, the hold-idle the still's own carrot.
        base = Image.open(out / f"{SP.base}.png").convert("RGB")
        prop = make_prop(Image.open(out / f"prop-cand-{args.use}.png").convert("RGB"), prop_length(base))
        prop.save(out / "prop.png")
        print(f"prop.png: {prop.width}x{prop.height} px")
        return
    if args.use is not None:
        still = Image.open(out / f"{SP.base}-cand-{args.use}.png").convert("RGB")
        canvas = make_canvas(normalize(still))
        canvas.save(out / f"{SP.base}.png")
        g = geometry(canvas)
        (out / "geometry.json").write_text(json.dumps(g, indent=2))
        print(f"{SP.base}.png + geometry.json: {g}")
        return
    key = need_key()
    prompt, stem = (SP.prop_prompt, "prop") if args.prop else (SP.still_prompt, SP.base)
    spent = sum(generate_still(key, prompt, out / f"{stem}-cand-{i}.png") for i in range(args.n))
    print(f"{args.n} candidates in {out}; ${spent:.3f}")


def load_nodes(out: Path) -> dict[str, Image.Image]:
    nodes = {}
    for node in (SP.base, *SP.node_from, *SP.composites):
        if (out / f"{node}.png").exists():
            nodes[node] = Image.open(out / f"{node}.png").convert("RGB")
    if nodes:
        g = json.loads((out / "geometry.json").read_text())
        for mirrored, src in SP.mirror.items():
            if src in nodes:
                nodes[mirrored] = mirror_about(nodes[src], g["cx"])
    return nodes


def derive_nodes(out: Path) -> None:
    """Poses that are cut, not generated: the last frame of the clip that gets
    there, and a pose with the prop laid before it (the pick-up's start)."""
    for node, src in SP.node_from.items():
        clip = out / "clips" / f"{src}.mp4"
        if not (out / f"{node}.png").exists() and clip.exists():
            normalize(Image.fromarray(read_frames(clip)[-1])).save(out / f"{node}.png")
            print(f"pose {node}: last frame of {src}")
    for node, src in SP.composites.items():
        if not (out / f"{node}.png").exists() and (out / f"{src}.png").exists() and (out / "prop.png").exists():
            g = json.loads((out / "geometry.json").read_text())
            img, centre = place_prop(Image.open(out / f"{src}.png").convert("RGB"),
                                     Image.open(out / "prop.png").convert("RGB"), g)
            img.save(out / f"{node}.png")
            (out / "prop.json").write_text(json.dumps({"centre": centre}))
            print(f"pose {node}: {src} with the {SP.prop} before it")


def cmd_clips(args) -> None:
    out, clips = args.out, args.out / "clips"
    clips.mkdir(exist_ok=True)
    for name in args.redo or []:
        (clips / f"{name}.mp4").unlink(missing_ok=True)
        # A pose cut from this clip, a pose built on it, and every clip that
        # starts or ends on one of them is stale.
        stale = {node for node, src in SP.node_from.items() if src == name}
        stale |= {node for node, src in SP.composites.items() if src in stale}
        for node in stale:
            (out / f"{node}.png").unlink(missing_ok=True)
        stale |= {m for m, src in SP.mirror.items() if src in stale}
        for dep, (first, last, _s, _p) in SP.clips.items():
            if first in stale or last in stale:
                (clips / f"{dep}.mp4").unlink(missing_ok=True)
    key, spent = need_key(), 0.0
    only = set(args.only) if args.only else set(SP.clips)
    tries: dict[str, int] = {}
    while True:
        derive_nodes(out)
        nodes = load_nodes(out)
        ready = [n for n in SP.clips if n in only and not (clips / f"{n}.mp4").exists() and tries.get(n, 0) < 2
                 and SP.clips[n][0] in nodes and (SP.clips[n][1] in nodes or SP.clips[n][1] is None)]
        if not ready:
            break
        est = sum(0.104 * SP.clips[n][2] for n in ready)
        if spent + est > args.budget:
            sys.exit(f"stopping: wave of {ready} would exceed the ${args.budget} budget (spent ${spent:.2f})")
        print(f"wave: {ready} (~${est:.2f})", flush=True)
        jobs = {}
        for n in ready:
            tries[n] = tries.get(n, 0) + 1
            jobs[n] = submit(key, n, nodes, args.seed + list(SP.clips).index(n) + 50 * (tries[n] - 1))
        spent += sum(collect(key, jobs, clips).values())
    left = [n for n in SP.clips if n in only and not (clips / f"{n}.mp4").exists()]
    if SP.composites and not (out / "prop.png").exists():
        print(f"no prop.png: run stand --prop first; {', '.join(SP.composites)} and the clips from it wait for it")
    print(f"spent ${spent:.3f}; missing: {left or 'none'}")


def build_rows(out: Path, meta: dict | None = None) -> list[tuple[str, list[np.ndarray]]]:
    """Cut every clip into its atlas rows; fill `meta` with each row's graph data."""
    meta = {} if meta is None else meta
    pace: dict[str, float] = {}  # gait -> ground speed settled on, sprite px/s
    g = json.loads((out / "geometry.json").read_text())
    derive_nodes(out)
    nodes = load_nodes(out)
    canon = {k: drop_isolated(classify(np.asarray(v), g)) for k, v in nodes.items() if k not in SP.mirror}
    for mirrored, src in SP.mirror.items():
        if src in canon:
            canon[mirrored] = np.fliplr(canon[src]).copy()
    # A pose the rabbit reaches without its carrot must show none of it: a
    # carrot still touching the rabbit in the drop's last frame would stay
    # in every crouch.
    for node in (*SP.node_from, *SP.composites):
        if node in canon and prop_cells(canon[node]).any():
            raise RuntimeError(f"pose {node} still shows part of the {SP.prop}: redo the clip it comes from")
    held = int(prop_cells(canon[SP.base]).sum())
    prop = prop_rows(out, g) if SP.prop and (out / "prop.json").exists() else None
    rows: list[tuple[str, list[np.ndarray]]] = []

    def head(g: np.ndarray, faces_right: bool = True) -> list[int]:
        """Where a name tag hangs: the top of the head, [x, y] in sprite px. The
        head is the highest point of the front half of the body; the back half
        is where a raised tail would win instead. The turn is the one clip
        whose facing changes mid-way, so it says which way each frame faces."""
        ys, xs = np.nonzero(g >= 0)
        if not len(ys):
            return [COLS // 2, 0]
        mid = (xs.min() + xs.max()) / 2
        front = xs >= mid if faces_right else xs <= mid
        top = int(ys[front].min())
        row = xs[front & (ys == top)]
        return [int(round((row.min() + row.max()) / 2)), top]

    def add(name, frames, fps, loop, src, dst):
        rows.append((name, frames))
        # A clip that ends in the mirrored pose faces right for its first half
        # and left for its second; every other clip faces right throughout.
        turns = dst in SP.mirror
        heads = [head(f, not (turns and i >= len(frames) / 2)) for i, f in enumerate(frames)]
        meta[name] = dict(row=len(rows) - 1, frames=len(frames), fps=fps, loop=loop, **{"from": src, "to": dst},
                          head=heads)

    for name, spec in SP.actions.items():
        clip = out / "clips" / f"{spec['clip']}.mp4"
        if not clip.exists():
            print(f"skip {name}: no clip", file=sys.stderr)
            continue
        frames = read_frames(clip)
        gr = grids_of(frames, g)
        first, last = SP.clips[spec["clip"]][:2]
        last = last or next(node for node, src in SP.node_from.items() if src == spec["clip"])
        if spec["kind"] == "gait":
            masks = [largest(~chroma(f)) for f in frames]
            c = cut_gait(gr, spec["n"], canon[first], masks, g["cell"])
            # steps: sprite px the page moves the animal after each frame, so planted paws stay put
            parts = {}
            for part, loop, src, dst in (("intro", False, first, f"{name}-loop"),
                                         ("loop", True, f"{name}-loop", f"{name}-loop"),
                                         ("outro", False, f"{name}-loop", first)):
                key = f"{name}-{part}"
                add(key, c[part], c["fps"], loop, src, dst)
                meta[key]["steps"] = c["steps"][part]
                parts[key] = meta[key]
            # A clip does not run faster than it walks by itself: the loop is
            # played at the rate that gives the gait its pace, the run GAIT_PACE
            # times the walk's. The ends play at the same rate: their steps are
            # read off their own paws (row_steps), so the ground they cover is
            # right at any cadence, and a change of cadence at the join is what
            # reads as a cat running in place before it stops.
            loop_m = parts[f"{name}-loop"]
            own = sum(loop_m["steps"]) * loop_m["fps"] / loop_m["frames"]
            if spec["clip"] != SP.pace_ref and SP.pace_ref not in pace:
                raise RuntimeError(f"{name}: the {SP.pace_ref} clip sets the pace and must be cut first")
            goal = SP.gait_pace.get(spec["clip"], 1.0) * pace.get(SP.pace_ref, own)
            for k in parts:
                parts[k]["rate"] = round(goal / own, 3)
            pace[spec["clip"]] = goal
            meta[f"{name}-loop"]["gait"] = c["info"]
        elif spec["kind"] == "oneshot":
            c = cut_oneshot(gr, spec["fps"], spec["seconds"], canon[first], canon[last])
            frames, extra = c["frames"], {}
            if name in SP.releases:
                if prop is None:
                    raise RuntimeError(f"{name}: no prop.json, so no {SP.prop} rows to hand the {SP.prop} to")
                frames, extra["release"] = cut_release(frames, held, prop["tumble"])
            if name in SP.grabs:
                frames, extra["grab"] = cut_grab(frames, held)
            add(name, frames, c["fps"], False, first, last)
            meta[name]["cut"] = c["info"]
            meta[name].update(extra)
            back = SP.reversals.get(name)
            if back:
                add(back, list(reversed(frames)), c["fps"], False, last, first)
            # Changing pose is the one thing a cat does dozens of times an hour
            # in the strip, and the clip spends most of its frames easing in and
            # out. Played briskly it still reads as a cat sitting down, and a
            # decision change costs half as much time.
            for k in filter(None, (name, back)):
                meta[k]["rate"] = SP.transition_rate.get(k, 1.0)
        else:
            c = cut_cycle(gr, spec["n"], canon[first], SP.clips[spec["clip"]][2])
            add(name, c["frames"], c["fps"], True, first, first)
    idle, node = SP.idle
    add(idle, [canon[node]], 1, True, node, node)
    if prop is not None:
        # The page turns the tumble along the carrot's flight so that every
        # landing is flat: its fps is only what the reviews play it at.
        add(f"{SP.prop}-tumble", prop["tumble"], 12, True, SP.prop, SP.prop)
        meta[f"{SP.prop}-tumble"]["pivot"] = prop["tumble_pivot"]
        meta[f"{SP.prop}-tumble"]["low"] = prop["tumble_low"]
        add(f"{SP.prop}-rest", [prop["rest"]], 1, True, SP.prop, SP.prop)
        meta[f"{SP.prop}-rest"]["pivot"] = prop["pivot"]
        meta[f"{SP.prop}-rest"]["low"] = [prop["rest_low"]]
    return rows


def cmd_build(args) -> None:
    out, meta = args.out, {}
    rows = build_rows(out, meta)
    width, height = write_atlas(rows, out)
    preview(rows, out / f"{SP.atlas}-preview.png")
    atlas = dict(
        cols=COLS, rows=ROWS, pitch_x=PITCH_X, pitch_y=PITCH_Y, gutter=GUTTER,
        width=width, height=height, tones=list(SP.tones),
        coats={k: dict(zip(COAT_TONES, v)) for k, v in SP.coats.items()},
        **({"paints": SP.paints} if SP.paints else {}), actions=meta)
    (out / f"{SP.atlas}.json").write_text(json.dumps(atlas, indent=2))
    print(f"atlas {width}x{height} sprite px, {len(rows)} rows -> {out}")
    for name, m in meta.items():
        print(f"  {name:14s} {m['frames']:2d} frames @ {m['fps']:5.2f} fps  {m['from']} -> {m['to']}")


REVIEW_MODEL = "anthropic/claude-fable-5.2"  # #1 multimodal, noometry.com/best/multimodal, Nov 2026
MOTION_MODEL = "google/gemini-4-argon"  # best-ranked model on that list that takes video input


def motion_system() -> str:
    return (
        f"You review a short pixel-art animation of a {SP.noun}, played exactly as a website footer plays it, "
        "against a plain background with a grey floor line. Watch the motion itself. Be strict: paws "
        "that slide along the floor without lifting, a body that glides or spins on the spot, a pose that "
        f"pops, a limb that teleports, a stride that does not match how far the {SP.noun} travels, or motion a "
        f"real {SP.noun} could not make, is a defect. Answer with JSON only."
    )


def review_system() -> str:
    return (
        f"You review pixel-art sprite animations of a {SP.noun} for a website footer. The {SP.noun} is seen in side "
        "view. Each image shows numbered frames left to right, in playback order, all aligned on the same "
        "floor line and the same horizontal anchor. Judge only what is visible. Be strict: a viewer sees "
        "these at 4x scale, so a pop, a missing limb, a frame that slides, a body part that teleports, or a "
        f"pose that is not physically possible for a {SP.noun} is a defect. Answer with JSON only."
    )


REVIEW_SCHEMA = (
    '{"verdict": "ok" | "minor" | "broken", "reads_as": "<what a viewer would think this shows, one '
    'sentence>", "defects": [{"frames": "<e.g. 3-4>", "issue": "<what is wrong>"}], "fix": "<the single '
    'most useful change, or empty>"}'
)


def strip(frames: list[np.ndarray], coat, labels: list[str], scale: int = 5, gap: int = 6) -> Image.Image:
    """Frames side by side on a shared floor line, each with its label above."""
    from PIL import ImageDraw
    cw, ch, top = COLS * scale, ROWS * scale, 18
    sheet = Image.new("RGB", (len(frames) * (cw + gap), ch + top + 4), (255, 255, 255))
    draw = ImageDraw.Draw(sheet)
    for i, im in enumerate(render(frames, coat, scale)):
        x = i * (cw + gap)
        sheet.paste(im, (x, top), im)
        draw.text((x + 4, 2), labels[i], fill=(90, 90, 90))
        draw.line((x, top + ch, x + cw, top + ch), fill=(200, 200, 200))
    return sheet


def cmd_review(args) -> None:
    """Ask a vision model to judge every animation, every loop seam and every join."""
    key, out = need_key(), args.out
    acts: dict = {}
    rows = build_rows(out, acts)  # the live cut, so frames and metadata agree
    coat = SP.coats[SP.preview_coat]
    frames = dict(rows)
    # A mirrored pose is its node seen from the other side; a pose with the
    # prop before it is its node too, the prop being the page's.
    node = lambda n: SP.mirror.get(n) or SP.composites.get(n) or n
    rdir = out / "review"
    rdir.mkdir(exist_ok=True)
    items = []
    keep = lambda n: not args.only or any(n == o or n.endswith(f"-{o}") or f"-{o}-" in n or n.startswith(f"{o}-") for o in args.only)
    for name, m in acts.items():
        if not keep(name):
            continue
        fr = frames[name]
        what = (f'Animation "{name}" ({m["frames"]} frames at {m["fps"]} fps, '
                f'{"loops" if m["loop"] else "plays once"}), from pose "{m["from"]}" to pose "{m["to"]}".')
        what += SP.notes.get(name, "")
        if m["loop"] and len(fr) >= 4:
            tail, head = fr[-3:], fr[:3]
            labels = [f"{len(fr) - len(tail) + i + 1}" for i in range(len(tail))] + [f"{i + 1}" for i in range(len(head))]
            items.append((f"seam-{name}", strip(tail + head, coat, labels),
                          f'Loop seam of "{name}": its last {len(tail)} frames then its first {len(head)}, as played when it repeats. Is the wrap seamless?'))
        items.append((f"anim-{name}", strip(fr, coat, [str(i + 1) for i in range(len(fr))]), what))
    for a, ma in acts.items():
        for b, mb in acts.items():
            if a == b or node(mb["from"]) != node(ma["to"]) or not (keep(a) or keep(b)):
                continue
            tail, head = frames[a][-3:], frames[b][:3]
            if ma["to"] in SP.mirror:  # the page mirrors what follows a turn
                head = [np.fliplr(f) for f in head]
            na = len(frames[a])
            labels = [f"{a} {na - len(tail) + i + 1}" for i in range(len(tail))] + [f"{b} {i + 1}" for i in range(len(head))]
            items.append((f"join-{a}--{b}", strip(tail + head, coat, labels),
                          f'Transition: the last {len(tail)} frames of "{a}" then the first {len(head)} of "{b}", played in a row. '
                          f"Is the cut between frame {len(tail)} and frame {len(tail) + 1} continuous (same pose, same position, same "
                          "facing), with no pop or jump?"))

    def parse(r: dict) -> dict:
        txt = r["choices"][0]["message"]["content"] or ""
        res = json.loads(txt[txt.index("{"): txt.rindex("}") + 1])
        if not isinstance(res.get("verdict"), str) or not isinstance(res.get("reads_as"), str):
            raise ValueError(f"reply misses verdict / reads_as: {txt[:200]}")
        res.setdefault("defects", [])
        res["cost"] = float((r.get("usage") or {}).get("cost") or 0)
        return res

    def ask(item):
        name, im, what = item
        im.save(rdir / f"{name}.png")
        body = {"model": REVIEW_MODEL, "max_tokens": 4000, "messages": [
            {"role": "system", "content": review_system()},
            {"role": "user", "content": [
                {"type": "text", "text": what + "\nReply with JSON of this shape: " + REVIEW_SCHEMA},
                {"type": "image_url", "image_url": {"url": data_url(im)}}]}]}
        return name, retry(lambda: parse(call(key, "POST", "/chat/completions", body)))

    def watch(item):
        name, clip, what = item
        body = {"model": MOTION_MODEL, "max_tokens": 4000, "messages": [
            {"role": "system", "content": motion_system()},
            {"role": "user", "content": [
                {"type": "text", "text": what + "\nReply with JSON of this shape: " + REVIEW_SCHEMA.replace(
                    '"<e.g. 3-4>"', '"<seconds, e.g. 0.4-0.8>"')},
                {"type": "video_url", "video_url": {
                    "url": "data:video/mp4;base64," + base64.b64encode(clip.read_bytes()).decode()}}]}]}
        return name, retry(lambda: parse(call(key, "POST", "/chat/completions", body)))

    motion = []
    for name, m in acts.items():
        if not keep(name):
            continue
        clip = rdir / f"motion-{name}.mp4"
        playback(frames[name], m, coat, clip)
        what = (f'Animation "{name}", from pose "{m["from"]}" to pose "{m["to"]}"'
                f'{", looped three times" if m["loop"] else ", played once between two short holds"}.')
        if name == "turn":
            what += f" It must read as the {SP.noun} turning round to face the other way by stepping, not spinning."
        motion.append((f"motion-{name}", clip, what))
    # The transitions are what breaks: a part alone can read fine while the
    # chain stand -> run-up -> loop -> braking -> stand slides or treads in
    # place at a join. Play every gait as the page does, each part at its own
    # rate and steps, and have the join judged in motion.
    for gait in {n.rsplit("-", 1)[0] for n in acts if n.endswith("-loop") and keep(n)}:
        parts = [f"{gait}-intro", f"{gait}-loop", f"{gait}-loop", f"{gait}-loop", f"{gait}-outro"]
        if not all(p in acts for p in parts):
            continue
        clip = rdir / f"motion-gait-{gait}.mp4"
        chain(frames, acts, parts, coat, clip)
        motion.append((f"motion-gait-{gait}", clip,
                       f'The whole "{gait}" gait as the page plays it: a {SP.pose_word} hold, the start ("{gait}-intro"), '
                       f'the loop three times, the stop ("{gait}-outro"), a {SP.pose_word} hold. Judge the two transitions '
                       f"above all: at the start and at the stop, do the paws stay planted on the floor line while the "
                       f"body gathers or settles, with no slide and no treading in place? Does the distance the {SP.noun} "
                       f"travels match its strides throughout, with no speed-up or slow-down at a join?"))
    # A recording of the page itself (the engine chaining every row, the prop
    # drawn by the page): the one place the whole behaviour can be seen.
    if args.page:
        motion.append(("motion-page", args.page, SP.page_note))

    with ThreadPoolExecutor(8) as pool:
        results = dict(pool.map(ask, items)) | dict(pool.map(watch, motion))
    (rdir / "review.json").write_text(json.dumps(results, indent=2))
    order = {"broken": 0, "error": 1, "minor": 2, "ok": 3}
    for name, r in sorted(results.items(), key=lambda kv: (order.get(kv[1]["verdict"], 9), kv[0])):
        print(f"{r['verdict']:7s} {name:32s} {r['reads_as']}")
        for d in r.get("defects", []):
            print(f"          [{d.get('frames')}] {d.get('issue')}")
        if r.get("fix"):
            print(f"          fix: {r['fix']}")
    print(f"{len(results)} reviews, ${sum(r['cost'] for r in results.values()):.3f} -> {rdir}")


def retry(fn, tries: int = 2) -> dict:
    """One failed review must not lose the others; a second attempt covers truncated replies."""
    err = None
    for _ in range(tries):
        try:
            return fn()
        except Exception as e:
            err = e
    return {"verdict": "error", "reads_as": "", "defects": [], "fix": str(err), "cost": 0}


def playback(frames: list[np.ndarray], m: dict, coat, dest: Path, scale: int = 4) -> None:
    """The animation as the page plays it: at its fps, moving `steps[i]` sprite px
    after frame i, a loop three times, a one-shot between half-second holds."""
    steps = m.get("steps") or [0.0] * len(frames)
    hold = round(m["fps"] / 2)
    if m["loop"]:
        seq, moves = frames * 3, steps * 3
    else:
        seq = [frames[0]] * hold + frames + [frames[-1]] * hold
        moves = [0.0] * hold + steps + [0.0] * hold
    xs = np.concatenate([[0.0], np.cumsum(moves)[:-1]]) * scale
    cw, ch = COLS * scale, ROWS * scale
    width = cw + int(xs[-1]) + 40
    floor = 20 + ch - scale  # the sprites' feet stand on their bottom row but one
    with tempfile.TemporaryDirectory() as tmp:
        for i, im in enumerate(render(seq, coat, scale)):
            canvas = Image.new("RGB", (width + width % 2, ch + 40), (250, 250, 250))
            canvas.paste(Image.new("RGB", (canvas.width, 1), (190, 190, 190)), (0, floor))
            canvas.paste(im, (20 + round(xs[i]), 20), im)
            canvas.save(f"{tmp}/f_{i:04d}.png")
        # The page plays a row at fps x rate; the reviewer must see the same thing.
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-framerate", str(m["fps"] * m.get("rate", 1.0)), "-i", f"{tmp}/f_%04d.png",
                        "-r", "30", "-pix_fmt", "yuv420p", "-c:v", "libx264", str(dest)], check=True)


def chain(frames: dict, acts: dict, parts: list[str], coat, dest: Path, scale: int = 4) -> None:
    """Several rows in a row, as the page chains them: each frame lasts its own
    part's period (1 / (fps x rate)) and moves that part's step, between two
    half-second holds of the first and last frames."""
    seq: list[tuple[np.ndarray, float, float]] = []  # frame, seconds, sprite px moved after it
    first, last = frames[parts[0]][0], frames[parts[-1]][-1]
    seq.append((first, 0.5, 0.0))
    for p in parts:
        m = acts[p]
        period = 1 / (m["fps"] * m.get("rate", 1.0))
        steps = m.get("steps") or [0.0] * m["frames"]
        seq += [(f, period, s) for f, s in zip(frames[p], steps)]
    seq.append((last, 0.5, 0.0))
    xs = np.concatenate([[0.0], np.cumsum([s for _, _, s in seq])[:-1]]) * scale
    cw, ch = COLS * scale, ROWS * scale
    width = cw + int(xs[-1]) + 40
    floor = 20 + ch - scale
    with tempfile.TemporaryDirectory() as tmp:
        lines = []
        for i, im in enumerate(render([f for f, _, _ in seq], coat, scale)):
            canvas = Image.new("RGB", (width + width % 2, ch + 40), (250, 250, 250))
            canvas.paste(Image.new("RGB", (canvas.width, 1), (190, 190, 190)), (0, floor))
            canvas.paste(im, (20 + round(xs[i]), 20), im)
            canvas.save(f"{tmp}/f_{i:04d}.png")
            lines += [f"file 'f_{i:04d}.png'", f"duration {seq[i][1]:.4f}"]
        lines.append(f"file 'f_{len(seq) - 1:04d}.png'")  # concat demuxer: the last duration needs a trailing entry
        Path(f"{tmp}/list.txt").write_text("\n".join(lines) + "\n")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", f"{tmp}/list.txt",
                        "-r", "30", "-pix_fmt", "yuv420p", "-c:v", "libx264", str(dest)], check=True)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--animal", choices=sorted(SPECIES), default="cat")
    ap.add_argument("--out", type=Path, help="work folder; .work for the cat, .work/<animal> for another")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("stand")
    s.add_argument("--n", type=int, default=3)
    s.add_argument("--use", type=int)
    s.add_argument("--prop", action="store_true", help="the prop's still (the carrot), not the animal's")
    c = sub.add_parser("clips")
    c.add_argument("--only", nargs="+")
    c.add_argument("--redo", nargs="+")
    c.add_argument("--budget", type=float, default=15.0)
    c.add_argument("--seed", type=int, default=int(time.time()) % 100000,
                   help="base seed; defaults to the clock so a redo never repeats the clip it replaces")
    sub.add_parser("build")
    r = sub.add_parser("review")
    r.add_argument("--only", nargs="+", help="action names; judges them and the joins that touch them")
    r.add_argument("--page", type=Path, help="a recording of the page playing the animal, judged in motion as a whole")
    args = ap.parse_args()
    global SP
    SP = SPECIES[args.animal]
    if args.out is None:
        args.out = Path(".work") if args.animal == "cat" else Path(".work") / args.animal
    {"stand": cmd_stand, "clips": cmd_clips, "build": cmd_build, "review": cmd_review}[args.cmd](args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
