#!/usr/bin/env python3
"""Fail-closed preflight for a separately provisioned, licensed LiteAvatar CPU POC.

Does not download weights, import upstream code, mutate FriendConnect data or
claim realtime performance. Run in a dedicated Python environment with CPU
PyTorch + onnxruntime (NOT onnxruntime-gpu). The licensed assets remain outside Git.
"""
import argparse
import json
from pathlib import Path
import sys
import time


def check_cpu(repo: Path, avatar: Path, audio: Path) -> dict:
    if not (repo / 'lite_avatar.py').is_file() or not (repo / 'audio2mouth_cpu.py').is_file():
        raise RuntimeError('Expected a reviewed LiteAvatar source checkout')
    if not avatar.is_dir() or not audio.is_file():
        raise RuntimeError('Licensed avatar directory and consented WAV are required')
    required = ['net_encode.pt', 'net_decode.pt', 'neutral_pose.npy', 'bg_video.mp4']
    missing = [name for name in required if not (avatar / name).is_file()]
    if missing or not (repo / 'weights' / 'model_1.onnx').is_file():
        raise RuntimeError('Missing licensed model/face files: ' + ', '.join(missing or ['weights/model_1.onnx']))
    import torch
    import onnxruntime as ort
    if torch.cuda.is_available():
        raise RuntimeError('CUDA is available; refuse ambiguous CPU-only benchmark')
    if 'CUDAExecutionProvider' in ort.get_available_providers():
        raise RuntimeError('GPU ONNX Runtime installed; install CPU-only onnxruntime')
    model = ort.InferenceSession(str(repo / 'weights' / 'model_1.onnx'), providers=['CPUExecutionProvider'])
    if model.get_providers() != ['CPUExecutionProvider']:
        raise RuntimeError('ONNX model did not use CPUExecutionProvider exclusively')
    started = time.monotonic()
    torch.jit.load(str(avatar / 'net_encode.pt'), map_location='cpu').eval()
    torch.jit.load(str(avatar / 'net_decode.pt'), map_location='cpu').eval()
    return {
        'status': 'CPU preflight only — streaming FPS not measured',
        'torch': torch.__version__, 'onnxruntime': ort.__version__,
        'onnx_providers': model.get_providers(), 'torch_device': 'cpu',
        'model_load_seconds': round(time.monotonic() - started, 3),
        'fps': None, 'call_minutes': None,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, required=True, help='Reviewed upstream source checkout')
    parser.add_argument('--avatar', type=Path, required=True, help='Licensed avatar assets, outside the application tree')
    parser.add_argument('--audio', type=Path, required=True, help='Consented test WAV; not uploaded')
    args = parser.parse_args()
    try:
        print(json.dumps(check_cpu(args.repo, args.avatar, args.audio)))
        return 0
    except (RuntimeError, ImportError, OSError) as exc:
        print(json.dumps({'status': 'BLOCKED_EXTERNAL', 'reason': str(exc)}), file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
