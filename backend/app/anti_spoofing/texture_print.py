from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

from .config import AntiSpoofingConfig


@dataclass
class PrintAnalysisResult:
    passed: bool
    score: float
    lbp_entropy: float
    fft_peak_z: float
    glare_ratio: float
    reason: str


def compute_lbp_entropy(gray_patch: np.ndarray) -> float:
    """Compute vectorized 8-neighbor Local Binary Pattern histogram Shannon entropy."""
    g = cv2.resize(gray_patch, (96, 96), interpolation=cv2.INTER_AREA).astype(np.int16)
    center = g[1:-1, 1:-1]
    lbp = np.zeros_like(center, dtype=np.uint8)
    neighbors = (
        (-1, -1), (-1, 0), (-1, 1), (0, 1),
        (1, 1), (1, 0), (1, -1), (0, -1),
    )
    for bit, (dy, dx) in enumerate(neighbors):
        nb = g[1 + dy : 95 + dy, 1 + dx : 95 + dx]
        lbp |= ((nb >= center).astype(np.uint8) << bit)

    hist = np.bincount(lbp.ravel(), minlength=256).astype(np.float64)
    hist /= hist.sum() + 1e-12
    nz = hist[hist > 0]
    return float(-np.sum(nz * np.log2(nz)))


def compute_native_fft_peak_z(channel: np.ndarray) -> float:
    """
    Detect periodic halftone/grid peaks in native-resolution frequency domain
    using a Hann-windowed 2D FFT without anti-aliasing downsampling.
    """
    h, w = channel.shape[:2]
    s = min(128, h, w)
    if s < 32:
        return 0.0
    cy, cx = h // 2, w // 2
    y1 = max(0, cy - s // 2)
    x1 = max(0, cx - s // 2)
    crop = channel[y1 : y1 + s, x1 : x1 + s].astype(np.float32)
    crop = crop - float(np.mean(crop))
    win = np.outer(np.hanning(s), np.hanning(s)).astype(np.float32)
    fshift = np.fft.fftshift(np.fft.fft2(crop * win))
    mag = np.log1p(np.abs(fshift))

    yy, xx = np.ogrid[:s, :s]
    dist = np.sqrt((yy - s / 2.0) ** 2 + (xx - s / 2.0) ** 2)
    # Evaluate mid-high frequency annulus outside DC lobe
    ring = mag[(dist >= s * 0.12) & (dist <= s * 0.46)]
    if ring.size < 16:
        return 0.0
    med = float(np.median(ring))
    mad = float(np.median(np.abs(ring - med))) * 1.4826 + 1e-6
    return float((np.max(ring) - med) / mad)


def analyze_print_attack(
    frame: np.ndarray,
    roi_bbox: tuple[int, int, int, int],
    config: AntiSpoofingConfig,
) -> PrintAnalysisResult:
    """
    Passive defense against printed photos, ID cards, and cut-out paper masks:
    1. LBP micro-texture entropy (over-smoothed paper ink vs organic skin texture)
    2. Native-resolution 2D FFT halftone frequency spikes (Y + chrominance Cr-Cb)
    3. Broad specular reflection / glossy paper glare in HSV space
    """
    x1, y1, x2, y2 = roi_bbox
    roi = frame[y1:y2, x1:x2]
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)

    # 1. LBP entropy on inner face crop (avoid hair/background corners)
    rh, rw = gray.shape[:2]
    iy1, iy2 = int(rh * 0.15), max(int(rh * 0.85), int(rh * 0.15) + 8)
    ix1, ix2 = int(rw * 0.15), max(int(rw * 0.85), int(rw * 0.15) + 8)
    inner_gray = gray[iy1:iy2, ix1:ix2]
    lbp_entropy = compute_lbp_entropy(inner_gray)

    # 2. Native-resolution FFT on luminance & chrominance residual
    ycrcb_native = cv2.cvtColor(roi, cv2.COLOR_BGR2YCrCb)
    chroma_diff = ycrcb_native[:, :, 1].astype(np.float32) - ycrcb_native[:, :, 2].astype(np.float32)
    luma_peak_z = compute_native_fft_peak_z(gray)
    chroma_peak_z = compute_native_fft_peak_z(chroma_diff)
    fft_peak_z = max(luma_peak_z, chroma_peak_z)

    # 3. Specular paper glare (broad connected low-saturation, ultra-bright washout)
    hsv = cv2.cvtColor(cv2.resize(roi, (112, 112), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2HSV)
    glare_mask = ((hsv[:, :, 1] <= config.glare_sat_max) & (hsv[:, :, 2] >= config.glare_val_min)).astype(np.uint8)
    # Remove tiny natural specular highlights (nose tip / glasses dots); keep broad planar sheen
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    broad_glare = cv2.morphologyEx(glare_mask, cv2.MORPH_OPEN, kernel)
    glare_ratio = float(np.mean(broad_glare > 0))

    reasons: list[str] = []
    if lbp_entropy < config.min_lbp_entropy:
        reasons.append(f"flat texture (lbp_ent={lbp_entropy:.2f})")
    if fft_peak_z > config.max_halftone_peak_z:
        reasons.append(f"periodic print/halftone pattern (fft_z={fft_peak_z:.2f})")
    if glare_ratio > config.max_print_glare_ratio:
        reasons.append(f"planar paper specular glare (glare={glare_ratio:.2f})")

    # Smooth score in [0, 1]
    ent_score = float(np.clip((lbp_entropy - (config.min_lbp_entropy - 1.0)) / 2.5, 0.0, 1.0))
    fft_penalty = float(np.clip((fft_peak_z - config.max_halftone_peak_z) / 3.0, 0.0, 1.0))
    glare_penalty = float(np.clip((glare_ratio - config.max_print_glare_ratio) / 0.25, 0.0, 1.0))
    score = float(np.clip(0.55 * ent_score + 0.45 * (1.0 - max(fft_penalty, glare_penalty)), 0.0, 1.0))

    passed = len(reasons) == 0
    return PrintAnalysisResult(
        passed=passed,
        score=score,
        lbp_entropy=lbp_entropy,
        fft_peak_z=fft_peak_z,
        glare_ratio=glare_ratio,
        reason="; ".join(reasons) if reasons else "ok",
    )
